import { describe, expect, it } from 'vitest';
import { InputLogger } from './input-log.js';
import { buildScenario } from './scenarios.js';

const press = (slice: number, value = true) =>
  ({ slice, kind: 'component', componentId: 'btn', name: 'pressed', value }) as const;

describe('InputLogger checkpoint cursor (IT-9)', () => {
  it('cursor counts applied inputs; live inputs insert at the cursor', () => {
    const scenario = buildScenario('button');
    const logger = new InputLogger(scenario, [press(5), press(10)]);
    scenario.circuit.sim.addObserver(logger);
    expect(logger.cursor).toBe(0);
    expect(logger.pending).toBe(2);
    scenario.circuit.sim.run(6); // slices 1..6: the slice-5 entry applies after slice 5
    expect(logger.cursor).toBe(1);
    logger.live({ kind: 'component', componentId: 'btn', name: 'pressed', value: false });
    expect(logger.cursor).toBe(2);
    expect(logger.entries.map((e) => e.slice)).toEqual([5, 6, 10]);
  });

  it('restoreCursor applies due entries exactly once at the current slice', () => {
    // A checkpoint at slice 10 captured a cursor of 1 (only the slice-5 input); the slice-10 inputs
    // were recorded afterwards. Restoring consumes them once, at the same point in the loop.
    const scenario = buildScenario('button');
    const entries = [press(5), press(10), press(10, false), press(20)];
    const logger = new InputLogger(scenario, entries, 1);
    expect(logger.cursor).toBe(1);
    scenario.circuit.sim.run(10);
    logger.restoreCursor(1);
    expect(logger.cursor).toBe(3); // both slice-10 entries consumed
    expect(logger.pending).toBe(1);
    // Same cursor, same slice: idempotent, never cumulative.
    logger.restoreCursor(1);
    expect(logger.cursor).toBe(3);
  });

  it('restoreCursor applies nothing when the target equals the checkpoint slice and no later entry is due', () => {
    const scenario = buildScenario('button');
    const logger = new InputLogger(scenario, [press(5), press(10)], 1);
    scenario.circuit.sim.run(6); // replay stops one slice after the checkpoint's own slice
    logger.restoreCursor(1);
    expect(logger.cursor).toBe(1); // the slice-10 input is still to come
  });

  it('restoreCursor validates the range', () => {
    const scenario = buildScenario('button');
    const logger = new InputLogger(scenario, [press(5)]);
    expect(() => logger.restoreCursor(-1)).toThrow(RangeError);
    expect(() => logger.restoreCursor(2)).toThrow(RangeError);
    expect(() => logger.restoreCursor(0.5)).toThrow(RangeError);
  });

  it('a constructor cursor skips initial application (entries are baked into the checkpoint)', () => {
    const scenario = buildScenario('button');
    const entries = [press(0), press(1)];
    const normal = new InputLogger(buildScenario('button'), entries);
    expect(normal.cursor).toBe(1); // the slice-0 entry applies at once
    const restored = new InputLogger(scenario, entries, 2);
    expect(restored.cursor).toBe(2); // nothing applied: both are baked into the checkpoint
  });

  it('truncateAfter drops the future, keeps same-slice entries, clamps the cursor', () => {
    const scenario = buildScenario('button');
    const logger = new InputLogger(scenario, [press(5), press(10), press(10, false), press(20)]);
    scenario.circuit.sim.addObserver(logger);
    scenario.circuit.sim.run(12);
    expect(logger.cursor).toBe(3);
    logger.truncateAfter(10, 12);
    expect(logger.entries.map((e) => e.slice)).toEqual([5, 10, 10]);
    expect(logger.cursor).toBe(3);
    expect(logger.pending).toBe(0);
    expect(logger.forkOf).toEqual({ slice: 10, parentEndSlice: 12 });
  });

  it('truncateAfter mid-log clamps a cursor beyond the remaining entries', () => {
    const scenario = buildScenario('button');
    const logger = new InputLogger(scenario, [press(5), press(20)]);
    scenario.circuit.sim.addObserver(logger);
    scenario.circuit.sim.run(25);
    expect(logger.cursor).toBe(2);
    logger.truncateAfter(10, 25);
    expect(logger.entries).toHaveLength(1);
    expect(logger.cursor).toBe(1);
  });
});
