#!/usr/bin/env node
// Performance budgets (Technical Design §17) against the built packages (`pnpm test:perf`), the code the
// simulation worker runs. Each figure is the median of several timed runs after a warm-up. Exits 1 when a
// budget is exceeded. ROBOSIM_PERF_SCALE scales every budget for machines slower than the reference.
import { buildNetlist, ohmmeterInstance, type NetlistInput } from '@robosim/sim-core';
import type { ProjectDocument } from '@robosim/shared';
import { initCodeAnalysis } from '@robosim/code-analysis';
import { nodeCodeAnalysisWasm } from '@robosim/code-analysis/node';
import {
  KEYFRAME_BUDGET_BYTES,
  MeasureHub,
  SCENARIOS,
  ScopeRecorder,
  SimHost,
  buildRun,
  builtinSource,
  type MeasureProbe,
  type ScenarioId,
  type WorkerToMain,
} from '@robosim/sim-runtime';

const SCALE = Number(process.env['ROBOSIM_PERF_SCALE'] ?? 1);

await initCodeAnalysis(nodeCodeAnalysisWasm()); // loading a project runs the code-aware safety rules

const median = (samples: number[]): number =>
  [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)] ?? NaN;

function timeMs(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

/** Average slice of a whole line-follower lap (Uno, 7 parts, physics, safety), until the challenge decides. */
function lapSliceMs(instrument: 'none' | 'energy' | 'meter' | 'scope' = 'none'): number {
  const run = buildRun({ scenario: 'line-follower' });
  let drain = () => {};
  if (instrument === 'energy') {
    // The power budget meter alone (TD §18.4), recording as while its panel is open.
    const hub = new MeasureHub(run);
    hub.setEnergy(true);
    run.circuit.sim.addObserver(hub);
    drain = () => void hub.energy?.drain();
  }
  if (instrument === 'scope') {
    // 4 channels (FR-SIM-14): 3 net voltages with their envelope + 1 part current, drained like the host.
    const hub = new MeasureHub(run);
    const parts = run.circuit.assembled.parts;
    const pins = parts.flatMap((p) => Object.keys(p.pins).map((pin) => ({ part: p.id, pin })));
    const rec = hub.set('scope', [
      ...pins.slice(0, 3).map((red): MeasureProbe => ({ kind: 'v', red, black: null })),
      { kind: 'i', pins: pins.slice(3, 4), scale: 1 },
    ]);
    run.circuit.sim.addObserver(hub);
    drain = () => void rec?.drain(run.circuit.sim);
  }
  if (instrument === 'meter') {
    // 8 probes of every kind (FR-SIM-13), read after every slice like the live meter.
    const hub = new MeasureHub(run);
    const parts = run.circuit.assembled.parts;
    const pins = parts.flatMap((p) => Object.keys(p.pins).map((pin) => ({ part: p.id, pin })));
    const probes: MeasureProbe[] = [
      ...pins.slice(0, 3).map((red): MeasureProbe => ({ kind: 'v', red, black: null })),
      ...pins.slice(3, 6).map((p): MeasureProbe => ({ kind: 'i', pins: [p], scale: 1 })),
      ...parts.slice(0, 2).map((p): MeasureProbe => ({ kind: 'p', part: p.id })),
    ];
    hub.set('meter', probes);
    run.circuit.sim.addObserver(hub);
  }
  let slices = 0;
  const ms = timeMs(() => {
    while (run.challenge?.result().status === 'running' && slices < 60_000) {
      run.circuit.sim.run(100);
      drain();
      slices += 100;
    }
  });
  return ms / slices;
}

/**
 * Average slice (ms) of `slices` slices of a built-in scenario with the scope on 4 channels (3 net
 * voltages + 1 current, drained every 33 slices like the host's frames), optionally in fine mode.
 */
function scopedSliceMs(id: ScenarioId, fine: boolean | 'none', slices = 2000): number {
  const run = buildRun({ scenario: id });
  const sim = run.circuit.sim;
  let drain = () => {};
  if (fine !== 'none') {
    const hub = new MeasureHub(run);
    hub.setFine(fine);
    const parts = run.circuit.assembled.parts;
    const pins = parts.flatMap((p) => Object.keys(p.pins).map((pin) => ({ part: p.id, pin })));
    const rec = hub.set('scope', [
      ...pins.slice(0, 3).map((red): MeasureProbe => ({ kind: 'v', red, black: null })),
      { kind: 'i', pins: pins.slice(0, 1), scale: 1 },
    ]);
    sim.addObserver(hub);
    drain = () => {
      rec?.drain(sim);
      if (rec instanceof ScopeRecorder) rec.drainFine(sim);
    };
  }
  sim.run(200); // power-on transients
  drain();
  const ms = timeMs(() => {
    for (let done = 0; done < slices; done += 33) {
      sim.run(33);
      drain();
    }
  });
  return ms / slices;
}

/** Real-time check (Release-Plan IT-3 exit): the slowest scenario with the scope on, in ms per slice. */
function slowestScoped(fine: boolean): { id: ScenarioId; ms: number } {
  // One pass over every scenario, then the median of 3 for the three slowest (noise picks the order).
  const first = SCENARIOS.map((id) => ({ id, ms: scopedSliceMs(id, fine, 1000) }));
  const top = first.sort((a, b) => b.ms - a.ms).slice(0, 3);
  return top
    .map(({ id }) => ({ id, ms: median([0, 1, 2].map(() => scopedSliceMs(id, fine))) }))
    .reduce((a, b) => (b.ms > a.ms ? b : a));
}

/** 100 resistor + LED pairs on the digital pins: 200 parts, 300 wires. */
function twoHundredParts(): Parameters<typeof buildRun>[0] {
  const { project, firmware } = builtinSource('blink');
  const pins = ['D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9', 'D10', 'D11', 'D12', 'D13'];
  const part = (id: string, type: string, props: Record<string, unknown>) => ({
    id,
    type,
    typeVersion: '1.0.0',
    x: 0,
    y: 0,
    rotation: 0,
    flipped: false,
    props,
  });
  const wire = (id: string, from: [string, string], to: [string, string], color: string) => ({
    id,
    from: { part: from[0], pin: from[1] },
    to: { part: to[0], pin: to[1] },
    color,
    points: [],
  });
  const components = [];
  const wires = [];
  for (let i = 0; i < 100; i++) {
    components.push(
      part(`r${i}`, 'passive.resistor', { ohms: 1000 }),
      part(`l${i}`, 'actuator.led', { color: 'red' }),
    );
    wires.push(
      wire(`a${i}`, ['board', pins[i % pins.length] ?? 'D13'], [`r${i}`, 'a'], 'yellow'),
      wire(`b${i}`, [`r${i}`, 'b'], [`l${i}`, 'a'], 'yellow'),
      wire(`c${i}`, [`l${i}`, 'k'], ['board', 'GND1'], 'black'),
    );
  }
  return { project: { ...project, components, wires } as ProjectDocument, firmware };
}

function netlistInput(): NetlistInput {
  const terminals: string[] = [];
  const connections: (readonly [string, string])[] = [];
  for (let i = 0; i < 200; i++) {
    terminals.push(`p${i}.a`, `p${i}.b`);
    connections.push([`p${i}.b`, `p${(i + 1) % 200}.a`]);
  }
  return { terminals, connections, ground: ['p0.a'] };
}

/** 25 resistor + capacitor pairs on D13: 50 parts, a transient re-solve every slice (TD §18.4 worst case). */
function fiftyReactiveParts(): Parameters<typeof buildRun>[0] {
  const { project, firmware } = builtinSource('blink');
  const components = [];
  const wires = [];
  for (let i = 0; i < 25; i++) {
    components.push(
      {
        id: `r${i}`,
        type: 'passive.resistor',
        typeVersion: '1.0.0',
        x: 0,
        y: 0,
        rotation: 0,
        flipped: false,
        props: { ohms: 1000 },
      },
      {
        id: `c${i}`,
        type: 'passive.capacitor-ceramic',
        typeVersion: '1.0.0',
        x: 0,
        y: 0,
        rotation: 0,
        flipped: false,
        props: { capacitanceNf: 100 },
      },
    );
    wires.push(
      {
        id: `a${i}`,
        from: { part: 'board', pin: 'D13' },
        to: { part: `r${i}`, pin: 'a' },
        color: 'yellow',
        points: [],
      },
      {
        id: `b${i}`,
        from: { part: `r${i}`, pin: 'b' },
        to: { part: `c${i}`, pin: 'a' },
        color: 'yellow',
        points: [],
      },
      {
        id: `g${i}`,
        from: { part: `c${i}`, pin: 'b' },
        to: { part: 'board', pin: 'GND1' },
        color: 'black',
        points: [],
      },
    );
  }
  return { project: { ...project, components, wires } as ProjectDocument, firmware };
}

/** Average slice (ms) of `slices` slices of a run, with or without the energy meter's hub. */
function runSliceMs(source: Parameters<typeof buildRun>[0], energy: boolean, slices = 2000): number {
  const run = buildRun(source);
  if (energy) {
    const hub = new MeasureHub(run);
    hub.setEnergy(true);
    run.circuit.sim.addObserver(hub);
  }
  return timeMs(() => run.circuit.sim.run(slices)) / slices;
}

function seekWindow(id: ScenarioId) {
  const { project, firmware } = builtinSource(id);
  const { successConditions: _, ...document } = project;
  let clock = 0;
  const capture: number[] = [];
  let largestBytes = 0;
  let retainedBytes = 0;
  const received = {
    timeline: null as Extract<WorkerToMain, { type: 'timeline' }> | null,
    seek: null as Extract<WorkerToMain, { type: 'seeked' }> | null,
    error: null as string | null,
  };
  const host = new SimHost(
    (message) => {
      if (message.type === 'timeline') received.timeline = message;
      if (message.type === 'seeked') received.seek = message;
      if (message.type === 'error') received.error = message.message;
    },
    () => clock,
    {
      shared: false,
      checkpointProfile: {
        now: () => performance.now(),
        record: (ms, bytes, retained) => {
          capture.push(ms);
          largestBytes = Math.max(largestBytes, bytes);
          retainedBytes = Math.max(retainedBytes, retained);
        },
      },
    },
  );
  host.handle({ type: 'load', project: document, firmware });
  host.handle({ type: 'control', action: 'run' });
  for (clock = 16; clock <= 60_000; clock += 16) host.tick();
  host.handle({ type: 'control', action: 'pause' });
  if (received.error) throw new Error(received.error);
  const keyframes = received.timeline?.keyframes ?? [];
  if (!keyframes.length) throw new Error(`${id}: no checkpoints in the reference run`);
  const points = [0, ...keyframes, 60_000];
  const worstGaps = points
    .slice(1)
    .map((to, i) => ({ to, gap: to - (points[i] ?? 0) }))
    .sort((a, b) => b.gap - a.gap)
    .slice(0, 8);
  const targets = new Set([
    ...worstGaps.map(({ to }) => to - 1),
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => n * 7500 - 1),
  ]);
  const samples = [...targets].map((slice) => {
    received.seek = null;
    const elapsed = timeMs(() => {
      host.handle({ type: 'seek', slice });
      for (let i = 0; i < 40 && !received.seek && !received.error; i++) host.tick();
    });
    const reply = received.seek as Extract<WorkerToMain, { type: 'seeked' }> | null;
    if (received.error || reply?.slice !== slice)
      throw new Error(`${id}: exact seek failed at ${slice}: ${received.error ?? 'no exact frame'}`);
    if (keyframes.some((kf) => kf <= slice) && reply.via !== 'keyframe')
      throw new Error(`${id}: unexpectedly replayed from zero at ${slice}`);
    host.handle({ type: 'seekLive' });
    return elapsed;
  });
  return {
    worstMs: Math.max(...samples),
    worstGap: worstGaps[0]?.gap ?? 0,
    count: keyframes.length,
    captureMs: median(capture),
    largestBytes,
    retainedBytes,
  };
}

const big = twoHundredParts();
const reactive50 = fiftyReactiveParts();
const bigRun = buildRun(big);
const net = netlistInput();
const budgets = [
  {
    name: 'Simulation slice, line-follower lap average (ms)',
    budget: 0.35,
    measure: () => (lapSliceMs(), median([lapSliceMs(), lapSliceMs(), lapSliceMs()])),
  },
  {
    name: 'Meter with 8 probes, added time per slice on the lap (µs)',
    budget: 5,
    measure: () => {
      lapSliceMs('meter');
      const runs = [0, 1, 2, 3, 4].map(() => (lapSliceMs('meter') - lapSliceMs()) * 1000);
      return Math.max(0, median(runs));
    },
  },
  {
    name: 'Scope with 4 channels, added time per slice on the lap (µs)',
    budget: 10,
    measure: () => {
      lapSliceMs('scope');
      const runs = [0, 1, 2, 3, 4].map(() => (lapSliceMs('scope') - lapSliceMs()) * 1000);
      return Math.max(0, median(runs));
    },
  },
  {
    // Recording only while the power panel is open (owner decision 2026-11-04; TD §18.4 said 1 %).
    name: 'Energy meter while recording, added time per slice on the lap (%)',
    budget: 8,
    measure: () => {
      lapSliceMs('energy');
      const runs = [0, 1, 2, 3, 4].map(() => (lapSliceMs('energy') / lapSliceMs() - 1) * 100);
      return Math.max(0, median(runs));
    },
  },
  {
    name: 'Energy meter while recording, re-solve every slice with 50 parts, added time (%)',
    budget: 12,
    measure: () => {
      runSliceMs(reactive50, true, 500);
      const runs = [0, 1, 2, 3, 4].map(
        () => (runSliceMs(reactive50, true) / runSliceMs(reactive50, false) - 1) * 100,
      );
      return Math.max(0, median(runs));
    },
  },
  {
    // 1 ms of simulated time per slice: below 1 ms of work per slice the run keeps RTF ≥ 1×.
    name: 'Scope with 4 channels, slowest built-in scenario (ms/slice; < 1 = real time)',
    budget: 1,
    measure: () => {
      const w = slowestScoped(false);
      console.warn(`     slowest: ${w.id}`);
      return w.ms;
    },
  },
  {
    name: 'Scope with 4 channels in fine mode, slowest built-in scenario (ms/slice; < 1 = real time)',
    budget: 1,
    measure: () => {
      const w = slowestScoped(true);
      console.warn(`     slowest: ${w.id}`);
      return w.ms;
    },
  },
  {
    name: 'Scope fine mode, extra time on no-flyback (the most sub-steps) (%)',
    budget: 15,
    measure: () => {
      scopedSliceMs('no-flyback', true, 500);
      const runs = [0, 1, 2, 3, 4].map(
        () => (scopedSliceMs('no-flyback', true) / scopedSliceMs('no-flyback', false) - 1) * 100,
      );
      return Math.max(0, median(runs));
    },
  },
  {
    name: 'Ohmmeter, first reading (fresh instance) @ 200 parts (ms)',
    budget: 30,
    measure: () => {
      const { assembled, net } = bigRun.circuit;
      const read = () => ohmmeterInstance(assembled)(net('r0.a'), net('l0.k'));
      read();
      return median([0, 1, 2, 3, 4].map(() => timeMs(read)));
    },
  },
  {
    name: 'Ohmmeter, cached reading @ 200 parts (ms)',
    budget: 2,
    measure: () => {
      const { assembled, net } = bigRun.circuit;
      const read = ohmmeterInstance(assembled);
      read(net('r0.a'), net('r0.b'));
      return median([0, 1, 2, 3, 4].map((i) => timeMs(() => read(net(`r${i}.a`), net(`r${i}.b`)))));
    },
  },
  {
    name: 'Circuit build + static safety pass @ 200 parts (ms)',
    budget: 50,
    measure: () => {
      for (let i = 0; i < 3; i++) buildRun(big);
      return median([0, 1, 2, 3, 4].map(() => timeMs(() => buildRun(big))));
    },
  },
  {
    name: 'Netlist build @ 200 parts (ms)',
    budget: 16,
    measure: () => {
      for (let i = 0; i < 10; i++) buildNetlist(net);
      return median([0, 1, 2, 3, 4].map(() => timeMs(() => buildNetlist(net))));
    },
  },
];

let failed = false;
for (const b of budgets) {
  const value = b.measure();
  const limit = b.budget * SCALE;
  const ok = value < limit;
  failed ||= !ok;
  console.warn(`${ok ? 'ok  ' : 'FAIL'} ${b.name}: ${value.toFixed(3)} (budget ${limit.toFixed(3)})`);
}
for (const id of ['blink', 'mosfet-ramp', 'sumo-bot'] satisfies ScenarioId[]) {
  const result = seekWindow(id);
  const seekOk = result.worstMs < 300;
  const captureOk = result.captureMs <= 2 * SCALE;
  const capOk = result.retainedBytes <= KEYFRAME_BUDGET_BYTES;
  const ok = seekOk && captureOk && capOk;
  failed ||= !ok;
  console.warn(
    `${ok ? 'ok  ' : 'FAIL'} IT-9 ${id}, seek across the full 60 s: ` +
      `${result.worstMs.toFixed(2)} ms worst seek, ${result.worstGap} slices worst retained gap, ` +
      `${result.count} checkpoints; median capture ${result.captureMs.toFixed(2)} ms, ` +
      `${(result.largestBytes / 1024).toFixed(1)} KiB largest checkpoint, ` +
      `${(result.retainedBytes / 1024 ** 2).toFixed(1)} MiB retained`,
  );
}
process.exitCode = failed ? 1 : 0;
