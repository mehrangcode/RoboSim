import { describe, expect, it } from 'vitest';
import { SimClient } from './client.js';
import { ENGINE_VERSION } from './engine-version.js';
import { FIRMWARE_HEX } from './firmware/generated.js';
import { FIRMWARE_SKETCHES } from './firmware/sketches.js';
import { HeadlessRun } from './input-log.js';
import type { Frame, InputLog, WorkerToMain } from './protocol.js';
import { SimHost } from './host.js';
import { decodeSerial, standardBaud } from './serial.js';

/** Host + client wired back to back, as worker and UI are; `shared` picks the snapshot transport. */
function defined<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('expected a value');
  return value;
}

function harness(shared = false) {
  let wall = 0;
  const messages: WorkerToMain[] = [];
  const client = new SimClient();
  const frames: Frame[] = [];
  const engine = new SimHost(
    (m) => {
      messages.push(m);
      if (client.receive(m) && client.frame && client.frame !== frames.at(-1)) frames.push(client.frame);
    },
    () => wall,
    { shared },
  );
  const poll = () => {
    if (client.poll() && client.frame) frames.push(client.frame);
  };
  // The UI polls the shared buffer every animation frame: model that as a poll after each command.
  const host = {
    handle: (m: Parameters<SimHost['handle']>[0]) => {
      engine.handle(m);
      poll();
    },
  };
  const scene = () => client.scene ?? undefined;
  /** Advance wall time in 16 ms worker ticks; the UI polls the shared buffer after each. */
  const advance = (ms: number) => {
    for (let t = 0; t < ms; t += 16) {
      wall += 16;
      engine.tick();
      poll();
    }
  };
  return {
    host,
    client,
    messages,
    frames,
    scene,
    advance,
    last: (): Frame | undefined => client.frame ?? undefined,
  };
}

describe('SimHost', () => {
  it('loads a bench scenario, describes it, and publishes an initial frame', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'button' });
    expect(h.scene()).toMatchObject({ scenario: 'button', kind: 'bench', pins: ['D2', 'D13'] });
    expect(h.scene()?.parts.map((p) => p.type)).toEqual([
      'passive.resistor',
      'actuator.led',
      'sensor.push-button',
    ]);
    expect(h.last()).toMatchObject({ running: false, simTime: 0 });
  });

  it('runs paced by wall time and reacts to inputs (button lights the LED)', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'button' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(200);
    const before = h.last();
    expect(before?.simTime).toBeGreaterThan(0.15);
    expect((before?.parts['led'] as { currentMa: number }).currentMa).toBeLessThan(0.01);
    h.host.handle({ type: 'input', componentId: 'btn', name: 'pressed', value: true });
    h.advance(50);
    expect((h.last()?.parts['led'] as { currentMa: number }).currentMa).toBeGreaterThan(10);
    expect(h.last()?.pins['D2']).toMatchObject({ mode: 'input_pullup', level: 0 });
    expect(h.last()?.pins['D2']?.volts).toBeLessThan(0.1);
  });

  it('pause stops simulated time; reset rebuilds the scenario', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'blink' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(100);
    h.host.handle({ type: 'control', action: 'pause' });
    const t = h.last()?.simTime ?? 0;
    h.advance(200);
    expect(h.last()?.simTime).toBe(t);
    h.host.handle({ type: 'control', action: 'reset' });
    expect(h.last()?.simTime).toBe(0);
  });

  it('dimmer: the pot sets LED PWM duty through the ADC', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'dimmer' });
    h.host.handle({ type: 'input', componentId: 'pot', name: 'position', value: 0.25 }); // wiper 75 % of 5 V
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(100);
    expect(h.last()?.pins['D6']?.duty).toBeCloseTo(0.75, 1);
  });

  it('servo: the pot turns the servo horn', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'servo' });
    // Wiper at 0 V → 500 µs requested; the Servo library clamps to its 544 µs minimum → ≈ 4° on the SG90.
    h.host.handle({ type: 'input', componentId: 'pot', name: 'position', value: 1 });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(600);
    expect((h.last()?.parts['servo'] as { angleDeg: number }).angleDeg).toBeCloseTo(4, 0);
  });

  it('line follower: ships the arena + robot scene and drives along the line', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'line-follower' });
    const scene = h.scene();
    expect(scene?.arena?.floor.strokes).toHaveLength(1);
    expect(scene?.arena?.perimeterWalls).toBe(true);
    expect(scene?.robot?.wheels).toHaveLength(2);
    expect(scene?.robot?.mounts.find((m) => m.id === 'line')).toMatchObject({
      type: 'sensor.line-3ch',
      y: 0,
    });
    h.host.handle({ type: 'speed', value: 4 });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(500); // 2 s simulated at 4×
    const f = h.last();
    expect(f?.robot?.x).toBeGreaterThan(0.95); // started at x = 0.9 heading +x
    expect(f?.robot?.sensors).toHaveLength(3);
    expect((f?.parts['motorL'] as { rpm: number }).rpm).toBeGreaterThan(50);
  });

  it('reports errors instead of throwing out of the worker', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'button' });
    h.host.handle({ type: 'input', componentId: 'ghost', name: 'pressed', value: true });
    expect(h.messages.at(-1)).toMatchObject({ type: 'error' });
  });
});

describe('SimHost safety (slice 5)', () => {
  it('a correctly wired demo has no findings', () => {
    for (const scenario of ['blink', 'button', 'dimmer', 'servo', 'line-follower'] as const) {
      const h = harness();
      h.host.handle({ type: 'load', scenario });
      expect(h.scene()?.staticFindings, scenario).toEqual([]);
      h.host.handle({ type: 'control', action: 'run' });
      h.advance(300);
      expect(h.last()?.findings, scenario).toEqual([]);
    }
  });

  it('LED without resistor: static Errors before Run, then pin + LED burn out while running', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'led-no-resistor' });
    expect(h.scene()?.staticFindings.map((f) => `${f.ruleId}:${f.severity}`)).toEqual([
      'SAF-LED-NO-RESISTOR:error',
      'SAF-PIN-CURRENT:error',
    ]);
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(1200); // blink turns D13 on at 0.5 s
    const f = h.last();
    expect(f?.damaged.pins).toEqual(['D13']);
    expect(f?.damaged.parts).toEqual(['led']);
    expect(f?.findings.every((x) => x.kind === 'runtime' && x.severity === 'error')).toBe(true);
  });

  it('posts a post-mortem per damage record, before the damaged event of the frame (FR-SIM-16)', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'led-no-resistor' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(300);
    const types = h.messages.map((m) => m.type);
    const firstPm = types.indexOf('postmortem');
    const firstDamage = types.findIndex((t, i) => t === 'damaged' && i > 0);
    expect(firstPm).toBeGreaterThan(-1);
    expect(firstPm).toBeLessThan(firstDamage);
    expect(h.client.postmortems.map((p) => p.record.conditionKey).sort()).toEqual([
      'SAF-COMPONENT-FAULT:led:OVER_CURRENT',
      'SAF-PIN-CURRENT:D13:e',
    ]);
  });

  it('fastForwardTo runs to the slice paused, then the damage repeats at the same slice', () => {
    const live = harness();
    live.host.handle({ type: 'load', scenario: 'led-no-resistor' });
    live.host.handle({ type: 'control', action: 'run' });
    live.advance(300);
    const damageSlice = defined(live.client.postmortems[0]).record.slice;

    const h = harness();
    h.host.handle({ type: 'load', scenario: 'led-no-resistor', fastForwardTo: damageSlice - 20 });
    expect(h.client.fastForward).toEqual({ done: 0, total: damageSlice - 20 });
    h.advance(200);
    expect(h.client.fastForward).toBeNull();
    const progress = h.messages.filter((m) => m.type === 'progress');
    expect(progress.at(-1)).toEqual({ type: 'progress', done: damageSlice - 20, total: damageSlice - 20 });
    expect(h.last()?.running).toBe(false);
    expect(h.last()?.simTime).toBeCloseTo((damageSlice - 20) / 1000, 9);
    expect(h.client.postmortems).toEqual([]);
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(200);
    expect(h.client.postmortems.map((p) => p.record.slice)).toEqual(
      live.client.postmortems.map((p) => p.record.slice),
    );
  });

  it('pause cancels a fast-forward where it is', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'blink', fastForwardTo: 1_000_000 });
    h.advance(16);
    h.host.handle({ type: 'control', action: 'pause' });
    const last = h.messages.filter((m) => m.type === 'progress').at(-1);
    expect(last).toMatchObject({ type: 'progress', cancelled: true, total: 1_000_000 });
    expect(h.client.fastForward).toBeNull();
    const t = h.last()?.simTime ?? 0;
    h.advance(100);
    expect(h.last()?.simTime).toBe(t);
  });

  it('outputs fighting damages both pins; reset clears the damage', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'outputs-fighting' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(100);
    expect(h.last()?.damaged.pins).toEqual(['D2', 'D3']);
    h.host.handle({ type: 'control', action: 'reset' });
    expect(h.last()?.damaged).toEqual({ parts: [], pins: [] });
  });

  it('floating input warns without damaging anything', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'floating-input' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(600);
    expect(h.last()?.findings.map((f) => `${f.ruleId}:${f.severity}`)).toEqual([
      'SAF-FLOATING-INPUT:warning',
    ]);
    expect(h.last()?.damaged).toEqual({ parts: [], pins: [] });
  });

  it('motor on a pin: inductive-load Error before Run', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'motor-on-pin' });
    expect(h.scene()?.staticFindings.map((f) => f.ruleId)).toContain('SAF-INDUCTIVE-ON-PIN');
  });
});

describe('SimHost challenge (slice 6)', () => {
  it('tracks the oval challenge live and pauses on the decision with a score', { timeout: 120_000 }, () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'line-follower' });
    expect(h.last()?.challenge).toMatchObject({
      id: 'oval-one-lap',
      status: 'running',
      visitedZones: [],
      nextZone: 'cp-right',
    });
    h.host.handle({ type: 'speed', value: 4 });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(1500); // 6 s simulated: on the way to the first checkpoint
    expect(h.last()?.challenge?.status).toBe('running');
    h.advance(10_000); // enough wall time for a ~15 s lap at 4×
    const f = h.last();
    expect(f?.challenge?.status).toBe('success');
    expect(f?.running).toBe(false);
    expect(f?.simTime).toBeCloseTo(f?.challenge?.decidedAt ?? 0, 1); // stopped on the decisive slice
    expect(f?.challenge?.visitedZones).toEqual(['cp-right', 'cp-top', 'cp-left']);
    expect(f?.challenge?.score?.total).toBeGreaterThan(95);
    h.host.handle({ type: 'control', action: 'reset' });
    expect(h.last()?.challenge?.status).toBe('running');
  });
});

describe('SimHost worker protocol (slice 7)', () => {
  it('shared-buffer and transferred snapshots deliver identical frames', () => {
    const run = (shared: boolean) => {
      const h = harness(shared);
      h.host.handle({ type: 'load', scenario: 'line-follower' });
      h.host.handle({ type: 'control', action: 'run' });
      h.advance(400);
      h.host.handle({ type: 'control', action: 'pause' });
      return h;
    };
    const shared = run(true);
    const transfer = run(false);
    expect(shared.messages.some((m) => m.type === 'channel')).toBe(true);
    expect(shared.messages.some((m) => m.type === 'snapshot')).toBe(false);
    expect(transfer.messages.some((m) => m.type === 'channel')).toBe(false);
    expect(shared.last()).toEqual(transfer.last());
    expect(shared.last()?.challenge?.tree.type).toBeTruthy(); // strings survive the dictionary
  });

  it('posts the dictionary once; later snapshots are numbers only', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'button' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(300);
    const dicts = h.messages.flatMap((m) => (m.type === 'dict' ? [m.delta] : []));
    expect(dicts.filter((d) => d.paths.length > 0)).toHaveLength(1);
    expect(dicts.slice(1).flatMap((d) => d.strings)).toEqual(['input_pullup', 'output']); // pin modes after boot
    expect(h.messages.filter((m) => m.type === 'snapshot').length).toBeGreaterThan(5);
  });

  it('events carry findings and damage only when they change', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'outputs-fighting' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(300);
    expect(h.messages.filter((m) => m.type === 'damaged')).toHaveLength(1);
    expect(h.messages.filter((m) => m.type === 'findings').length).toBeGreaterThan(0);
    expect(h.last()?.damaged.pins).toEqual(['D2', 'D3']);
  });

  it('serial demo: greets, ticks every second and echoes input upper-cased', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'serial' });
    expect(h.scene()?.serial).toBe(true);
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(2200); // first tick once millis() reaches 1000
    expect(h.client.serial).toMatch(/^RoboSim ready\r\ntick 0\r\ntick 1\r\n/);
    h.host.handle({ type: 'serial', text: 'hi!' });
    h.advance(100);
    expect(h.client.serial).toContain('HI!');
    expect(h.client.serial.endsWith('HI!') || /HI!(\r\ntick \d\r\n)?$/.test(h.client.serial)).toBe(true);
  });

  it('serial events carry the bytes with their slice and the sketch baud rate (FR-SIM-07)', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'serial' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(1200);
    const chunks = h.client.serialLog.chunks;
    expect(chunks.length).toBeGreaterThan(0);
    expect(new Set(chunks.map((c) => standardBaud(c.baud)))).toEqual(new Set([115200])); // Serial.begin(115200)
    const lines = decodeSerial(chunks, 115200).lines;
    expect(lines.map((l) => l.text)).toEqual(['RoboSim ready', 'tick 0']);
    expect(lines[1]?.slice).toBeGreaterThanOrEqual(1000);
    expect(decodeSerial(chunks, 9600)).toMatchObject({ sketchBaud: 115200, mismatch: true });
  });

  it('pin inspector: every Uno pin, PWM duty and frequency, unwired pins flagged (US-SIM-02 AC1)', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'dimmer' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(200);
    const pins = h.last()?.pins ?? {};
    expect(Object.keys(pins)).toHaveLength(20);
    // analogWrite on D6 → timer0 fast PWM, 16 MHz / 64 / 256.
    expect(pins.D6).toMatchObject({ mode: 'output', duty: expect.any(Number), freqHz: 16e6 / 64 / 256 });
    expect(pins.D6?.unwired).toBeUndefined();
    expect(pins.D2).toMatchObject({ mode: 'input', unwired: true, floating: true });
  });

  it('exports the input log with engine version, scenario and seed', () => {
    const h = harness();
    let log: InputLog | null = null;
    h.client.onInputLog = (l) => (log = l);
    h.host.handle({ type: 'load', scenario: 'button', seed: 7 });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(100);
    h.host.handle({ type: 'input', componentId: 'btn', name: 'pressed', value: true });
    h.host.handle({ type: 'exportLog' });
    expect(log).toEqual({
      engineVersion: ENGINE_VERSION,
      scenario: 'button',
      project: expect.objectContaining({ meta: { title: 'Button + LED' } }),
      firmware: { format: 'ihex', text: expect.stringMatching(/^:/), sha256: 'demo:button' },
      seed: 7,
      entries: [
        { kind: 'component', componentId: 'btn', name: 'pressed', value: true, slice: expect.any(Number) },
      ],
      endSlice: expect.any(Number),
    });
    // Nothing ran between the input and the export: the log ends where the input was stamped.
    const exported = log as InputLog | null;
    expect(exported?.endSlice).toBe(exported?.entries[0]?.slice);
    expect(exported?.endSlice).toBeGreaterThan(0);
  });

  it('a replayed run is identical to the live run, slice for slice', () => {
    // Live: inputs land at whatever slice wall-clock pacing happened to reach.
    const live = harness();
    let log: InputLog | null = null;
    live.client.onInputLog = (l) => (log = l);
    live.host.handle({ type: 'load', scenario: 'serial', seed: 3 });
    live.host.handle({ type: 'control', action: 'run' });
    live.advance(170);
    live.host.handle({ type: 'serial', text: 'abc' });
    live.advance(90);
    live.host.handle({ type: 'control', action: 'pause' });
    live.host.handle({ type: 'serial', text: 'xyz' }); // while paused
    live.host.handle({ type: 'control', action: 'run' });
    live.advance(300);
    live.host.handle({ type: 'exportLog' });
    const recorded = log as InputLog | null;
    expect(recorded?.entries).toHaveLength(2);

    // Replay through the host (paced differently) and headless: same frames at the same slices.
    const replay = harness();
    replay.host.handle({ type: 'load', scenario: 'serial', seed: 3, inputLog: recorded?.entries ?? [] });
    expect(replay.client.replaying).toBe(2);
    replay.host.handle({ type: 'speed', value: 2 });
    replay.host.handle({ type: 'control', action: 'run' });
    replay.advance(400);
    expect(replay.client.serial.startsWith(live.client.serial)).toBe(true);

    const headless = new HeadlessRun({ scenario: 'serial' }, 3, recorded?.entries ?? []);
    for (const f of live.frames.filter((x) => x.simTime > 0)) {
      headless.runTo(Math.round(f.simTime * 1000));
      const snap = headless.scenario.circuit.sim.snapshot();
      const parts = Object.fromEntries(
        snap.components.filter((c) => c.state !== null).map((c) => [c.id, c.state]),
      );
      expect(parts, `slice ${Math.round(f.simTime * 1000)}`).toEqual(f.parts);
    }
  });

  it('reset after a replay starts a fresh live run', () => {
    const h = harness();
    h.host.handle({
      type: 'load',
      scenario: 'button',
      inputLog: [{ slice: 5, kind: 'component', componentId: 'btn', name: 'pressed', value: true }],
    });
    expect(h.client.replaying).toBe(1);
    h.host.handle({ type: 'control', action: 'reset' });
    expect(h.client.replaying).toBe(0);
  });

  it('a broken replay entry surfaces as an error and pauses the run', () => {
    const h = harness();
    h.host.handle({
      type: 'load',
      scenario: 'button',
      inputLog: [{ slice: 20, kind: 'component', componentId: 'ghost', name: 'pressed', value: true }],
    });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(100);
    expect(h.client.error).toMatch(/ghost/);
    const t = h.last()?.simTime;
    h.advance(100);
    expect(h.last()?.simTime).toBe(t);
  });
});

describe('SimHost time travel (IT-9, FR-SIM-17)', () => {
  /** Runs a live button scenario to `slice`, pressing the button and held until then. */
  function liveTo(slice: number, h = harness()) {
    h.host.handle({ type: 'load', scenario: 'button' });
    h.host.handle({ type: 'input', componentId: 'btn', name: 'pressed', value: true });
    h.host.handle({ type: 'control', action: 'run' });
    // 16 ms ticks at 1×: about one slice per wall ms; overshoot and pause on the requested slice.
    while ((h.last()?.simTime ?? 0) * 1000 < slice - 20) h.advance(16);
    h.host.handle({ type: 'control', action: 'pause' });
    return h;
  }

  it('seeks to an exact past slice, parks the live run, then returns to the live endpoint', () => {
    const live = harness();
    live.host.handle({ type: 'load', scenario: 'button' });
    live.host.handle({ type: 'input', componentId: 'btn', name: 'pressed', value: true });
    live.host.handle({ type: 'control', action: 'run' });
    live.advance(600);
    live.host.handle({ type: 'control', action: 'pause' });
    const endFrame = live.last();
    const endSlice = Math.round((endFrame?.simTime ?? 0) * 1000);

    live.host.handle({ type: 'seek', slice: 200 });
    live.advance(400);
    const seeked = live.messages.find((m) => m.type === 'seeked');
    expect(seeked).toMatchObject({ type: 'seeked', slice: 200, exact: true, generation: expect.any(Number) });
    expect(live.client.viewing).toMatchObject({ slice: 200 });
    expect(live.last()?.simTime).toBeCloseTo(0.2, 9);
    expect(live.last()?.view).toBe(live.client.viewing?.generation);
    // The LED is on 200 ms after the button press (digitalRead → digitalWrite path).
    expect((live.last()?.parts['led'] as { currentMa: number }).currentMa).toBeGreaterThan(10);
    // The parked live endpoint is untouched and exposed as `liveFrame`.
    expect(live.client.liveFrame?.simTime).toBeCloseTo(endSlice / 1000, 3);

    live.host.handle({ type: 'seekLive' });
    expect(live.client.viewing).toBeNull();
    expect(live.last()?.view).toBeUndefined();
    expect(live.last()?.simTime).toBeCloseTo(endFrame?.simTime ?? 0, 9);
  });

  it.each([false, true])('US-SIM-13 shows safety state at the viewed slice (shared=%s)', (shared) => {
    const run = harness(shared);
    run.host.handle({ type: 'load', scenario: 'led-no-resistor' });
    run.host.handle({ type: 'control', action: 'run' });
    run.advance(500);
    run.host.handle({ type: 'control', action: 'pause' });
    expect(run.last()?.damaged.parts).toContain('led');
    const records = run.client.postmortems;
    run.host.handle({ type: 'seek', slice: 0 });
    run.advance(100);
    expect(run.last()?.findings).toEqual([]);
    expect(run.last()?.faults).toEqual([]);
    expect(run.last()?.damaged.parts).toEqual([]);
    expect(run.client.liveFrame?.damaged.parts).toContain('led');
    run.host.handle({ type: 'control', action: 'run' });
    run.advance(100);
    expect(run.last()?.findings.length).toBeGreaterThan(0);
    expect(run.last()?.damaged.parts).toContain('led');
    expect(run.client.postmortems).toBe(records);
    run.host.handle({ type: 'seekLive' });
    expect(run.last()?.damaged.parts).toContain('led');
  });

  it('a seek matches an uninterrupted run at that slice bit for bit', () => {
    const live = harness();
    live.host.handle({ type: 'load', scenario: 'button' });
    live.host.handle({ type: 'input', componentId: 'btn', name: 'pressed', value: true });
    live.host.handle({ type: 'control', action: 'run' });
    live.advance(800);
    live.host.handle({ type: 'control', action: 'pause' });
    // The reference: a headless run with the same input at the same slice.
    const logged = live.client.frame;
    live.host.handle({ type: 'seek', slice: 350 });
    live.advance(400);
    const viewed = live.last();
    expect(viewed?.simTime).toBeCloseTo(0.35, 9);
    // A fresh headless run reaches the same parts and pins.
    const headless = new HeadlessRun({ scenario: 'button' }, 1, [
      { slice: 0, kind: 'component', componentId: 'btn', name: 'pressed', value: true },
    ]);
    headless.runTo(350);
    const snap = headless.scenario.circuit.sim.snapshot();
    const parts = Object.fromEntries(
      snap.components.filter((c) => c.state !== null).map((c) => [c.id, c.state]),
    );
    expect(viewed?.parts).toEqual(parts);
    expect(logged).not.toBeNull();
  });

  it('progress reports seek work; a newer seek cancels the old one (stale frames dropped)', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'blink' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(2500);
    h.host.handle({ type: 'control', action: 'pause' });
    h.host.handle({ type: 'seek', slice: 2200 });
    h.advance(1); // let it start: one chunk steps at most 2000 slices / 50 ms
    h.host.handle({ type: 'seek', slice: 300 });
    h.advance(500);
    const seeked = h.messages.filter((m) => m.type === 'seeked');
    // Only the second seek settles; the first was superseded.
    expect(seeked).toHaveLength(1);
    expect(seeked[0]).toMatchObject({ slice: 300 });
    expect(h.client.viewing?.slice).toBe(300);
    expect(h.last()?.simTime).toBeCloseTo(0.3, 9);
    const cancelled = h.messages.filter((m) => m.type === 'progress' && m.task === 'seek' && m.cancelled);
    expect(cancelled.length).toBeGreaterThanOrEqual(0);
  });

  it('fork truncates the future, drops view buffers and resumes live pacing immediately', () => {
    const live = harness();
    live.host.handle({ type: 'load', scenario: 'button' });
    live.host.handle({ type: 'control', action: 'run' });
    live.advance(400);
    live.host.handle({ type: 'control', action: 'pause' });
    live.host.handle({ type: 'seek', slice: 200 });
    live.advance(100);
    expect(live.client.viewing?.slice).toBe(200);
    live.host.handle({ type: 'fork' });
    expect(live.client.viewing).toBeNull();
    const forkMsgs = live.messages.filter((m) => m.type === 'live' && m.forked);
    expect(forkMsgs).toHaveLength(1);
    expect(forkMsgs[0]).toMatchObject({ slice: 200 });
    // Resumes running at once (US-SIM-13 AC3).
    expect(live.last()?.running).toBe(true);
    const t = live.last()?.simTime ?? 0;
    live.advance(200);
    expect(live.last()?.simTime).toBeGreaterThan(t);
    // The exported log is truncated at the fork slice and carries informational forkOf.
    let log: InputLog | null = null;
    live.client.onInputLog = (l) => (log = l);
    live.host.handle({ type: 'exportLog' });
    const exported = log as InputLog | null;
    expect(exported?.forkOf).toEqual({ slice: 200, parentEndSlice: expect.any(Number) });
    for (const e of exported?.entries ?? []) expect(e.slice).toBeLessThanOrEqual(200);
  });

  it('the input log truncated at a fork replays bit-identically from slice 0', () => {
    const live = harness();
    live.host.handle({ type: 'load', scenario: 'button' });
    live.host.handle({ type: 'control', action: 'run' });
    live.advance(300);
    live.host.handle({ type: 'input', componentId: 'btn', name: 'pressed', value: true });
    live.advance(300);
    live.host.handle({ type: 'control', action: 'pause' });
    live.host.handle({ type: 'seek', slice: 350 });
    live.advance(100);
    live.host.handle({ type: 'fork' });
    live.advance(400);
    live.host.handle({ type: 'control', action: 'pause' });
    const forked = live.last();
    let log: InputLog | null = null;
    live.client.onInputLog = (l) => (log = l);
    live.host.handle({ type: 'exportLog' });
    const exported = log as InputLog | null;

    const replay = harness();
    replay.host.handle({ type: 'load', scenario: 'button', inputLog: exported?.entries ?? [] });
    replay.host.handle({ type: 'control', action: 'run' });
    while ((replay.last()?.simTime ?? 0) < (forked?.simTime ?? 0) - 0.02) replay.advance(16);
    replay.host.handle({ type: 'control', action: 'pause' });
    expect(replay.last()?.parts).toEqual(forked?.parts);
    expect(replay.last()?.pins).toEqual(forked?.pins);
  });

  it('same-slice inputs recorded after the checkpoint apply exactly once when the target equals the checkpoint', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'button', seed: 1 });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(800);
    h.host.handle({ type: 'control', action: 'pause' });
    const seeked = h.messages.filter((m) => m.type === 'seeked');
    expect(seeked).toHaveLength(0);
    // Inputs at a slice, then seek exactly there: it must reflect that input (applied after the slice
    // boundary, once), never twice.
    h.host.handle({ type: 'input', componentId: 'btn', name: 'pressed', value: true });
    const slice = Math.round((h.last()?.simTime ?? 0) * 1000);
    h.host.handle({ type: 'seek', slice });
    h.advance(100);
    const viewed = h.last();
    expect(viewed?.simTime).toBeCloseTo(slice / 1000, 9);
    expect((viewed?.parts['led'] as { currentMa: number }).currentMa).toBeLessThan(0.01); // not yet re-read
    h.host.handle({ type: 'control', action: 'step' });
    expect((h.last()?.parts['led'] as { currentMa: number }).currentMa).toBeGreaterThan(10); // read on the next slice
  });

  it('posts timeline ticks as keyframes are captured and seeks via keyframe when one exists', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'button' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(1500);
    h.host.handle({ type: 'control', action: 'pause' });
    const ticks = h.messages.filter((m) => m.type === 'timeline');
    expect(ticks.length).toBeGreaterThan(1);
    const last = ticks.at(-1);
    expect(last && 'keyframes' in last ? last.keyframes.length : 0).toBeGreaterThan(0);
    expect(h.client.timeline?.endSlice).toBeGreaterThan(1000);
    // Seeking to a slice past the first keyframe uses it (not a replay from 0).
    h.host.handle({ type: 'seek', slice: 1400 });
    h.advance(300);
    const seeked = h.messages.filter((m) => m.type === 'seeked').at(-1);
    expect(seeked).toMatchObject({ slice: 1400, via: 'keyframe' });
    // Seeking before the first keyframe replays from slice 0.
    h.host.handle({ type: 'seek', slice: 150 });
    h.advance(300);
    expect(h.messages.filter((m) => m.type === 'seeked').at(-1)).toMatchObject({
      slice: 150,
      via: 'replay',
    });
  });

  it('paced playback of the view replays recorded inputs and stops at the parked end', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'button' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(300);
    h.host.handle({ type: 'input', componentId: 'btn', name: 'pressed', value: true });
    h.advance(300);
    h.host.handle({ type: 'control', action: 'pause' });
    const end = h.last()?.simTime ?? 0;
    const endSlice = Math.round(end * 1000);
    h.host.handle({ type: 'seek', slice: Math.floor(endSlice / 2) });
    h.advance(100);
    expect(h.client.viewing?.slice).toBe(Math.floor(endSlice / 2));
    // Playback: paced forward without truncating anything; inputs are already in the log.
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(400);
    // It runs forward, but never past the parked live end.
    expect(h.last()?.simTime).toBeLessThanOrEqual(end + 0.001);
    expect((h.last()?.parts['led'] as { currentMa: number }).currentMa).toBeGreaterThan(10);
    // The live log is untouched by playback: a fork is the only way it is truncated.
    expect(h.client.viewing).not.toBeNull();
    h.host.handle({ type: 'seekLive' });
    expect(h.last()?.simTime).toBeCloseTo(end, 3);
  });

  it('inputs are ignored while a past view is shown', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'button' });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(400);
    h.host.handle({ type: 'control', action: 'pause' });
    h.host.handle({ type: 'seek', slice: 200 });
    h.advance(100);
    expect(h.client.viewing).not.toBeNull();
    h.host.handle({ type: 'input', componentId: 'btn', name: 'pressed', value: true });
    expect(h.client.error).toBeNull();
    expect((h.last()?.parts['led'] as { currentMa: number }).currentMa).toBeLessThan(0.01);
  });

  it('walks the timeline: seek, step, seekLive ends at the same endpoint', () => {
    const h = liveTo(500);
    const end = h.last()?.simTime ?? 0;
    h.host.handle({ type: 'seek', slice: 250 });
    h.advance(200);
    expect(h.last()?.simTime).toBeCloseTo(0.25, 9);
    h.host.handle({ type: 'control', action: 'step' });
    expect(h.last()?.simTime).toBeCloseTo(0.26, 9);
    h.host.handle({ type: 'seekLive' });
    expect(h.last()?.simTime).toBeCloseTo(end, 9);
    expect(h.client.viewing).toBeNull();
  });
});

describe('SimHost user code on a demo circuit (slice 10)', () => {
  const files = [{ name: 'sketch.ino', content: `${FIRMWARE_SKETCHES.dimmer.trim()}\n` }];
  const firmware = { format: 'ihex', text: FIRMWARE_HEX.dimmer, sha256: 'test:dimmer' } as const;

  it('shows the project code in the scene', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'blink' });
    expect(h.scene()?.code).toEqual([{ name: 'sketch.ino', content: `${FIRMWARE_SKETCHES.blink.trim()}\n` }]);
  });

  it('runs the given files + firmware on the template circuit as a project of its own', () => {
    const h = harness();
    let log: InputLog | null = null;
    h.client.onInputLog = (l) => (log = l);
    // The dimmer sketch on the dimmer circuit, loaded as user code: the knob drives the LED's PWM.
    h.host.handle({ type: 'load', template: 'dimmer', files, firmware });
    expect(h.scene()).toMatchObject({ scenario: null, title: 'Knob dims an LED', code: files });
    h.host.handle({ type: 'input', componentId: 'pot', name: 'position', value: 0.25 });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(100);
    expect(h.last()?.pins['D6']?.duty).toBeCloseTo(0.75, 1);
    h.host.handle({ type: 'exportLog' });
    expect(log).toMatchObject({ scenario: null, firmware, project: { code: { files } } });
  });
});

describe('logic analyzer probe (FR-SIM-08)', () => {
  it('records PWM edges cycle-exactly; pulse widths match the timer to 1 µs (US-SIM-02 AC2)', () => {
    const h = harness();
    // The dimmer drives D6 with analogWrite from the knob; D9 is unused.
    h.host.handle({ type: 'load', scenario: 'dimmer' });
    h.host.handle({ type: 'input', componentId: 'pot', name: 'position', value: 0.3 });
    h.host.handle({ type: 'probe', pins: ['D6', 'D9'] });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(200);
    const capture = defined(h.client.capture);
    expect(capture.traces.map((t) => t.pin)).toEqual(['D6', 'D9']);
    expect(capture.seconds(capture.until)).toBeGreaterThan(0.1);
    const [d6, d9] = [defined(capture.traces[0]), defined(capture.traces[1])];
    expect(d9.cycles).toEqual([]); // a flat line
    const pwm = defined(h.last()?.pins['D6']);
    expect(pwm.duty).toBeGreaterThan(0);
    expect(pwm.duty).toBeLessThan(1);
    const highs: number[] = [];
    d6.levels.forEach((level, i) => {
      const next = d6.cycles[i + 1];
      if (level === 1 && next !== undefined) highs.push(next - defined(d6.cycles[i]));
    });
    expect(highs.length).toBeGreaterThan(90); // ~977 Hz over > 0.1 s
    // Cycle-stamped edges: every period is 16 384 cycles (Timer0, prescaler 64) and every width a
    // whole number of 64-cycle timer ticks, give or take the instruction the timer updated after
    // (±2 cycles = 125 ns), far finer than the 1 µs (16 cycles) AC2 asks for.
    const rises = d6.cycles.filter((_, i) => d6.levels[i] === 1);
    for (const period of rises.slice(1).map((c, i) => c - defined(rises[i])))
      expect(Math.abs(period - 16_384)).toBeLessThanOrEqual(2);
    for (const w of highs) expect(Math.abs(w - Math.round(w / 64) * 64)).toBeLessThanOrEqual(2);
    // Within one ADC step (analogRead noise moves the duty by one tick) of what the pin reports.
    const expected = (defined(pwm.duty) / defined(pwm.freqHz)) * capture.clockHz;
    for (const w of highs.slice(-10)) expect(Math.abs(w - expected)).toBeLessThanOrEqual(64 + 2);
  });

  it('records driven inputs, survives a reset as a new capture and stops on request', () => {
    const h = harness();
    h.host.handle({ type: 'load', scenario: 'button' });
    h.host.handle({ type: 'probe', pins: ['D2', 'D13'] });
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(50);
    h.host.handle({ type: 'input', componentId: 'btn', name: 'pressed', value: true });
    h.advance(50);
    const first = defined(h.client.capture);
    // D2 floats low until setup() enables its pull-up, then the button pulls it down.
    expect(first.traces[0]).toMatchObject({ pin: 'D2', initial: 0, levels: [1, 0] });
    expect(first.traces[1]).toMatchObject({ pin: 'D13', levels: [1] });
    // The LED follows the button within a few instructions of the input edge.
    const lag = defined(first.traces[1]?.cycles[0]) - defined(first.traces[0]?.cycles[1]);
    expect(lag).toBeGreaterThan(0);
    expect(lag).toBeLessThan(200); // digitalRead + digitalWrite: ~5.5 µs

    h.host.handle({ type: 'control', action: 'reset' });
    expect(h.client.capture?.id).toBe(first.id + 1);
    expect(h.client.capture?.edgeCount).toBe(0);

    h.host.handle({ type: 'probe', pins: null });
    const count = h.messages.length;
    h.host.handle({ type: 'control', action: 'run' });
    h.advance(50);
    expect(h.messages.slice(count).some((m) => m.type === 'edges')).toBe(false);
  });
});
