import { describe, expect, it } from 'vitest';
import type { Simulation, SliceContext } from '../scheduler.js';
import type { PlanckWorld } from '../world/planck-world.js';
import type { ArenaSpec } from '../world/types.js';
import { ConditionTree, type TickState } from './evaluate.js';
import type { ChallengeSpec, ConditionSpec } from './spec.js';
import { ChallengeTracker } from './tracker.js';

/** Fails when any reachable value is a function or a class instance: checkpoints are in-worker data. */
function assertPlainData(value: unknown, path = 'state'): void {
  const kind = typeof value;
  if (value === null || kind === 'boolean' || kind === 'number' || kind === 'string' || kind === 'undefined')
    return;
  expect(kind, `${path} must not be a function`).not.toBe('function');
  if (Array.isArray(value)) {
    value.forEach((entry, i) => assertPlainData(entry, `${path}[${i}]`));
    return;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  expect(proto === Object.prototype || proto === null, `${path} must be plain data`).toBe(true);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    assertPlainData(entry, `${path}.${key}`);
  }
}

/** Scriptable world stand-in: the tracker reads only bodies / collisionCount / isOnLine. */
class FakeWorld {
  position: { x: number; y: number } | null = { x: 0, y: 0 };
  collisions = 0;
  onLine = true;
  bodies() {
    return this.position ? [{ id: 'robot', position: this.position, angle: 0 }] : [];
  }
  collisionCount(): number {
    return this.collisions;
  }
  isOnLine(): boolean {
    return this.onLine;
  }
}

const ARENA = {
  zones: [{ id: 'goal', kind: 'goal', center: { x: 1, y: 0 }, radiusM: 0.2 }],
} as unknown as ArenaSpec;

const SPEC: ChallengeSpec = {
  id: 'state-test',
  condition: {
    all: [
      { type: 'reachZone', zone: 'goal' },
      { type: 'pinState', pin: 'D13', level: 1, forS: 0.5 },
      { type: 'serialMatches', pattern: 'done' },
      { type: 'timeLimit', seconds: 60 },
    ],
  },
  score: [
    { type: 'onLineRatio', weight: 20 },
    { type: 'timeBonus', under: 30, weight: 80 },
  ],
};

function fakeSim() {
  let serialCb: ((bytes: Uint8Array) => void) | null = null;
  const pins = new Map<string, 0 | 1>();
  const sim = {
    simTime: 0,
    mcu: {
      uart: () => ({
        onData: (cb: (bytes: Uint8Array) => void) => {
          serialCb = cb;
          return () => undefined;
        },
      }),
    },
    mcuBus: {
      outputOf: (pin: string) => (pins.has(pin) ? { mode: 'output', level: pins.get(pin) } : undefined),
    },
  };
  return {
    sim: sim as unknown as Simulation,
    send(text: string): void {
      serialCb?.(Uint8Array.from(text, (ch) => ch.charCodeAt(0)));
    },
    setPin(pin: string, level: 0 | 1): void {
      pins.set(pin, level);
    },
  };
}

function ctx(slice: number, simTime: number): SliceContext {
  return { slice, simTime } as unknown as SliceContext;
}

interface Rig {
  tracker: ChallengeTracker;
  world: FakeWorld;
  send(text: string): void;
  setPin(pin: string, level: 0 | 1): void;
}

function rig(): Rig {
  const { sim, send, setPin } = fakeSim();
  const world = new FakeWorld();
  return {
    tracker: new ChallengeTracker(sim, world as unknown as PlanckWorld, ARENA, SPEC),
    world,
    send,
    setPin,
  };
}

/**
 * The scripted run: pin high at 1.0 s, off-line only on the first sample (ratio 3/4 at 1.3 s),
 * serial 'done' at 1.4 s, pin sustained at 1.5 s, into the goal at 1.6 s — decided success at 1.6 s.
 * Ticks land on evaluation slices (multiples of 10).
 */
function preScript(r: Rig): void {
  r.send('boot\n');
  r.setPin('D13', 1);
  r.world.onLine = false;
  r.tracker.afterSlice(ctx(100, 1.0));
  r.world.onLine = true;
  r.tracker.afterSlice(ctx(110, 1.1));
  r.tracker.afterSlice(ctx(120, 1.2));
  r.tracker.afterSlice(ctx(130, 1.3));
}

function postScript(r: Rig): void {
  // Pin state is MCU state, not tracker state: a real restore rewrites the bus, so the pin is high here.
  r.setPin('D13', 1);
  r.send('done');
  r.tracker.afterSlice(ctx(140, 1.4));
  r.tracker.afterSlice(ctx(150, 1.5));
  r.world.position = { x: 1, y: 0 };
  r.tracker.afterSlice(ctx(160, 1.6));
  r.tracker.afterSlice(ctx(170, 1.7));
  r.tracker.afterSlice(ctx(180, 1.8));
}

describe('ChallengeTracker checkpoint state (IT-9, ADR-027)', () => {
  it('captures plain data with no functions — the live TickState closures stay out', () => {
    const r = rig();
    preScript(r);
    const snap = r.tracker.snapshotState();
    assertPlainData(snap);
    const second = r.tracker.snapshotState();
    expect(second).toEqual(snap); // capture is a pure read
  });

  it('a fresh tracker restored mid-run continues bit-identically without any pre-run', () => {
    const a = rig();
    preScript(a);
    const snap = a.tracker.snapshotState();
    postScript(a);

    // The restored tracker never saw the pre-script: everything before 1.3 s comes from the snapshot.
    const b = rig();
    b.tracker.restoreState(snap);
    postScript(b);

    expect(b.tracker.isDecided).toBe(true);
    expect(b.tracker.result()).toEqual(a.tracker.result());
    expect(b.tracker.result().decidedAt).toBeCloseTo(1.6, 9);
    expect(b.tracker.result().status).toBe('success');
  });

  it('restores the scalar last-tick data: result() before any further slice matches the capture point', () => {
    const a = rig();
    preScript(a);
    const snap = a.tracker.snapshotState();
    const atCapture = a.tracker.result();

    const b = rig(); // fresh: no slices at all
    b.tracker.restoreState(snap);
    const restored = b.tracker.result();

    expect(restored).toEqual(atCapture);
    expect(restored.metrics.simTime).toBeCloseTo(1.3, 9);
    expect(restored.metrics.onLineRatio).toBeCloseTo(0.75, 12); // 3 of 4 samples on line
  });

  it('carries the decided outcome: no re-decision, decidedAt stays at the original slice time', () => {
    const a = rig();
    preScript(a);
    postScript(a); // decided at 1.6 s
    const snap = a.tracker.snapshotState();
    a.tracker.afterSlice(ctx(190, 1.9));

    const b = rig();
    b.tracker.restoreState(snap);
    expect(b.tracker.isDecided).toBe(true);
    expect(b.tracker.result()).toEqual(a.tracker.result());
    // Further slices must not move decidedAt — the frozen decision is part of the state.
    b.tracker.afterSlice(ctx(190, 1.9));
    b.tracker.afterSlice(ctx(200, 2.0));
    expect(b.tracker.result().decidedAt).toBeCloseTo(1.6, 9);
  });

  it('one snapshot seeds isolated restores and is never consumed', () => {
    const a = rig();
    preScript(a);
    const snap = a.tracker.snapshotState();
    const snapJson = JSON.stringify(snap);
    postScript(a);

    const run = () => {
      const r = rig();
      r.tracker.restoreState(snap);
      postScript(r);
      return r.tracker.result();
    };
    const first = run();
    const second = run();
    expect(first).toEqual(a.tracker.result());
    expect(second).toEqual(first);
    expect(JSON.stringify(snap)).toBe(snapJson);
  });

  it('rejects corrupt state', () => {
    const r = rig();
    for (const bad of [
      null,
      'x',
      {},
      { serial: 1, serialVersion: 0, samples: 0, onLineSamples: 0, last: null, decided: null, tree: {} },
      {
        serial: '',
        serialVersion: 0,
        samples: 0,
        onLineSamples: 0,
        last: { simTime: '1' },
        decided: null,
        tree: {},
      },
    ]) {
      expect(() => r.tracker.restoreState(bad)).toThrow(TypeError);
    }
  });
});

describe('ConditionTree checkpoint state', () => {
  const LAP_ARENA = {
    zones: [
      { id: 'start', kind: 'start' },
      { id: 'a', kind: 'checkpoint' },
      { id: 'b', kind: 'checkpoint' },
    ],
  };

  function tickState(t: number, zone?: string): TickState {
    return {
      simTime: t,
      robot: { x: 0, y: 0 },
      inZone: (id) => id === zone,
      objectInZone: () => true,
      collisions: 0,
      onLineRatio: 1,
      serialTail: '',
      serialVersion: 0,
      pinLevel: () => null,
    };
  }

  it('carries lap progress: a restored tree finishes the second lap, not the first', () => {
    const spec: ConditionSpec = {
      all: [
        { type: 'laps', count: 2 },
        { type: 'timeLimit', seconds: 60 },
      ],
    };
    const lap = (t0: number): [number, string][] => [
      [t0, 'a'],
      [t0 + 1, 'b'],
      [t0 + 2, 'start'],
    ];
    const tree = new ConditionTree(spec, LAP_ARENA);
    tree.update(tickState(0, 'start'));
    for (const [t, zone] of lap(1)) tree.update(tickState(t, zone)); // lap 1 complete at t=3
    expect(tree.view().children?.[0]?.params).toMatchObject({ laps: 1 });
    assertPlainData(tree.snapshotState());
    const snap = tree.snapshotState();

    // Fresh tree, no pre-ticks: the first lap exists only inside the snapshot.
    const restored = new ConditionTree(spec, LAP_ARENA);
    restored.restoreState(snap);
    expect(restored.view()).toEqual(tree.view());
    expect(restored.status).toBe('pending'); // one lap done, one to go
  });

  it('restored tree continues identically and finishes exactly when the reference does', () => {
    const spec: ConditionSpec = {
      all: [
        { type: 'laps', count: 2 },
        { type: 'timeLimit', seconds: 60 },
      ],
    };
    const lap = (t0: number): [number, string][] => [
      [t0, 'a'],
      [t0 + 1, 'b'],
      [t0 + 2, 'start'],
    ];
    const trace = (t: ConditionTree, steps: [number, string][]): string[] =>
      steps.map(([time, zone]) => {
        t.update(tickState(time, zone));
        return `${t.status}${t.final ? '!' : ''}`;
      });

    const reference = new ConditionTree(spec, LAP_ARENA);
    reference.update(tickState(0, 'start'));
    trace(reference, lap(1));
    const snap = reference.snapshotState();
    const viewBefore = reference.view();
    const refTrace = trace(reference, lap(4));

    const restored = new ConditionTree(spec, LAP_ARENA);
    restored.restoreState(snap);
    expect(restored.view()).toEqual(viewBefore);
    expect(trace(restored, lap(4))).toEqual(refTrace);
    expect(restored.status).toBe('met');
    expect(restored.final).toBe(true);
    // Had lap progress been lost, the restore would complete only lap 1 here.
    expect(restored.view().children?.[0]?.params).toMatchObject({ laps: 2 });
  });

  it('rejects a mismatched tree shape', () => {
    const spec: ConditionSpec = {
      all: [
        { type: 'reachZone', zone: 'a' },
        { type: 'reachZone', zone: 'b' },
      ],
    };
    const tree = new ConditionTree(spec, LAP_ARENA);
    expect(() => tree.restoreState(null)).toThrow(TypeError);
    expect(() => tree.restoreState({ status: 'pending' })).toThrow(TypeError); // no children
    const snap = tree.snapshotState() as { children: unknown[] };
    expect(() => tree.restoreState({ ...snap, children: snap.children.slice(0, 1) })).toThrow(TypeError);
    expect(() => tree.restoreState({ ...snap, nope: 1 })).toThrow(TypeError);
  });
});
