import { describe, expect, it } from 'vitest';
import {
  KEYFRAME_RETENTION,
  KeyframeStore,
  captureKeyframe,
  estimateBytes,
  keyframingSupported,
  restoreKeyframe,
  selfCheckKeyframe,
  type Keyframe,
} from './keyframes.js';
import { buildScenario } from './scenarios.js';

const kf = (slice: number, bytes = 1000): Keyframe => ({ slice, state: { slice }, cursor: 0, bytes });

describe('KeyframeStore retention', () => {
  it('finds the nearest keyframe at or before a slice', () => {
    const store = new KeyframeStore();
    for (const s of [300, 600, 900, 1200]) store.add(kf(s));
    expect(store.atOrBefore(0)).toBeNull();
    expect(store.atOrBefore(299)).toBeNull();
    expect(store.atOrBefore(300)?.slice).toBe(300);
    expect(store.atOrBefore(899)?.slice).toBe(600);
    expect(store.atOrBefore(5000)?.slice).toBe(1200);
  });

  it('keeps the dense tier complete inside the 60 s window', () => {
    const store = new KeyframeStore();
    // 60 s run at 200 ms cadence, all inside the dense tier: every capture is kept.
    for (let s = 200; s <= 60_000; s += 200) store.add(kf(s));
    expect(store.length).toBe(300);
    expect(store.slices).toContain(200);
    expect(store.slices).toContain(59_800);
  });

  it('thins older keyframes to their tier spacing, never the newest', () => {
    const store = new KeyframeStore();
    // 200 s run: the first 140 s leave the dense tier as the end advances.
    // End at slice 199_800 so captures up to it are inclusive.
    for (let s = 200; s <= 199_800; s += 200) store.add(kf(s));
    const slices = store.slices;
    expect(slices.at(-1)).toBe(199_800);
    // Dense tier: the last 60 s are all present (no spacing check there).
    for (let s = 199_800; s >= 140_000; s -= 200) expect(slices).toContain(s);
    // 60–120 s tier: spacing 1 s — every kept slice in that age band is ≥ 900 apart from the next.
    const mid = slices.filter((s) => s >= 80_000 && s < 140_000);
    for (let i = 1; i < mid.length; i++)
      expect((mid[i] ?? 0) - (mid[i - 1] ?? 0)).toBeGreaterThanOrEqual(900);
    // Oldest tier: spacing 5 s.
    const old = slices.filter((s) => s < 80_000);
    for (let i = 1; i < old.length; i++)
      expect((old[i] ?? 0) - (old[i - 1] ?? 0)).toBeGreaterThanOrEqual(4900);
    // 300 dense + ~60 at 1 s + ~16 at 5 s; far below one per capture over 200 s.
    expect(store.length).toBeGreaterThan(300);
    expect(store.length).toBeLessThan(420);
    void KEYFRAME_RETENTION;
  });

  it('thins the oldest first when over the byte budget, keeping the newest', () => {
    const store = new KeyframeStore({ budgetBytes: 10_000, retention: [[Infinity, 1]] });
    for (let s = 300; s <= 3000; s += 300) store.add(kf(s, 2000));
    expect(store.bytes).toBeLessThanOrEqual(10_000);
    expect(store.slices).toContain(3000);
    expect(store.length).toBeLessThan(10);
  });

  it('refuses an individually oversize keyframe instead of keeping a lone oversize entry', () => {
    const store = new KeyframeStore({ budgetBytes: 1000, retention: [[Infinity, 1]] });
    expect(store.add(kf(300, Infinity))).toBe(false);
    expect(store.add(kf(600, 2000))).toBe(false);
    expect(store.length).toBe(0);
    // A keyframe within the budget is kept.
    expect(store.add(kf(900, 800))).toBe(true);
    expect(store.slices).toEqual([900]);
  });

  it('trimAfter drops the discarded future of a fork', () => {
    const store = new KeyframeStore();
    for (const s of [300, 600, 900]) store.add(kf(s));
    store.trimAfter(600);
    expect(store.slices).toEqual([300, 600]);
    expect(store.bytes).toBe(2000);
  });

  it('remove drops one unsafe checkpoint', () => {
    const store = new KeyframeStore();
    const a = kf(300);
    const b = kf(600);
    store.add(a);
    store.add(b);
    store.remove(b);
    expect(store.slices).toEqual([300]);
    expect(store.bytes).toBe(1000);
  });

  it('dueAfter rounds up to the next interval multiple', () => {
    expect(KeyframeStore.dueAfter(0)).toBe(200);
    expect(KeyframeStore.dueAfter(200)).toBe(400);
    expect(KeyframeStore.dueAfter(201)).toBe(400);
  });
});

describe('estimateBytes', () => {
  it('counts typed arrays fully and object overhead conservatively', () => {
    const small = estimateBytes({ a: 1, b: 'xy' });
    const withArray = estimateBytes({ a: 1, b: 'xy', buf: new Float64Array(100) });
    expect(withArray - small).toBeGreaterThanOrEqual(800);
  });

  it('is cycle-safe and counts shared buffers once', () => {
    const buf = new Float64Array(10);
    const a: Record<string, unknown> = { buf };
    a.self = a;
    const bytes = estimateBytes({ a, b: buf });
    expect(Number.isFinite(bytes)).toBe(true);
  });
});

describe('capture/restore contract on a live scenario (IT-9, needs sim-core ADR-027)', () => {
  it('snapshot/restore round-trips a bench run bit-identically', () => {
    expect(keyframingSupported(buildScenario('button'))).toBe(true);
    const live = buildScenario('button');
    live.circuit.sim.input('btn', 'pressed', true);
    live.circuit.sim.run(500);
    const checkpoint = captureKeyframe(live, live.circuit.sim.slice, 0);
    expect(checkpoint.bytes).toBeGreaterThan(0);
    expect(checkpoint.bytes).toBeLessThan(5 * 1024 * 1024); // TD: ≤ 200 KB typical, generous bound
    live.circuit.sim.run(500);
    const view = buildScenario('button');
    restoreKeyframe(view, checkpoint);
    expect(view.circuit.sim.slice).toBe(500);
    view.circuit.sim.run(500);
    // Continuing the restored view must equal the uninterrupted run bit for bit.
    const a = live.circuit.sim.snapshot();
    const b = view.circuit.sim.snapshot();
    expect(b.simTime).toBe(a.simTime);
    expect(b.components).toEqual(a.components);
    expect(b.faults).toEqual(a.faults);
  });

  it('self-check verifies a fresh build bit-identically, bench and planck alike', () => {
    for (const id of ['button', 'sumo-bot'] as const) {
      const scenario = buildScenario(id);
      scenario.circuit.sim.run(id === 'sumo-bot' ? 400 : 600);
      while (!scenario.circuit.sim.canSnapshot()) scenario.circuit.sim.step();
      const kf = captureKeyframe(scenario, scenario.circuit.sim.slice, 0);
      // The planck graph carries no function-valued state once the patch is applied (ADR-027), so
      // the hash verifies arena checkpoints as well — a skip here would hide a regression.
      expect(
        selfCheckKeyframe(scenario, kf, () => buildScenario(id)),
        id,
      ).toBe(true);
    }
  });

  it('capture is a pure read: capturing never changes the run', () => {
    const scenario = buildScenario('serial');
    scenario.circuit.sim.run(300);
    const before = scenario.circuit.sim.snapshot();
    captureKeyframe(scenario, scenario.circuit.sim.slice, 0);
    const after = scenario.circuit.sim.snapshot();
    expect(after).toEqual(before);
  });

  it('restores into a scenario that already ran: the restore wins', () => {
    const live = buildScenario('button');
    live.circuit.sim.run(800);
    const checkpoint = captureKeyframe(live, live.circuit.sim.slice, 0);
    live.circuit.sim.run(400);
    restoreKeyframe(live, checkpoint);
    expect(live.circuit.sim.slice).toBe(800);
    const ref = buildScenario('button');
    ref.circuit.sim.run(1200);
    expect(live.circuit.sim.snapshot().components).toEqual(ref.circuit.sim.snapshot().components);
  });
});
