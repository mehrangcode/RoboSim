import { describe, expect, it } from 'vitest';
import type {
  DiodeHandle,
  MnaSolution,
  ReactiveState,
  SourceHandle,
  TransistorHandle,
} from '../contracts.js';
import {
  AveragedSolution,
  MnaCircuit,
  WeightedSolution,
  ZERO_SOLUTION,
  restoreSolution,
  shapeOf,
  snapshotSolution,
  type MnaCircuitState,
} from './circuit.js';
import { OWNER_MCU } from './ledger.js';
import { SingularMatrixError, luSolveInPlace } from './lu.js';

const TOL = 1e-9;

/** Walks a checkpoint: plain data only (no functions, no typed arrays, all numbers finite). */
function expectPlainData(value: unknown, path = 'state'): void {
  if (typeof value === 'function') throw new Error(`function at ${path}`);
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`non-finite at ${path}`);
  if (value === null || typeof value !== 'object') return;
  if (ArrayBuffer.isView(value)) throw new Error(`typed array at ${path}`);
  for (const [key, child] of Object.entries(value)) expectPlainData(child, `${path}.${key}`);
}

/** The INIT-5 barrier: a checkpoint must survive structured/JSON cloning unchanged. */
function jsonRoundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe('luSolveInPlace', () => {
  it('solves a system that needs pivoting', () => {
    const a = Float64Array.from([0, 2, 1, 1, 1, 1, 2, 1, 0]);
    const b = Float64Array.from([5, 4, 4]); // x = [1, 2, 1]
    luSolveInPlace(a, b, 3);
    expect(Array.from(b).map((v) => Math.round(v * 1e12) / 1e12)).toEqual([1, 2, 1]);
  });

  it('throws on a singular matrix', () => {
    expect(() => luSolveInPlace(Float64Array.from([1, 2, 2, 4]), Float64Array.from([1, 2]), 2)).toThrow(
      SingularMatrixError,
    );
  });
});

describe('MnaCircuit', () => {
  it('solves a voltage divider', () => {
    const c = new MnaCircuit(2);
    const src = c.voltageSource(1, 0, 9);
    c.resistor(1, 2, 1000);
    c.resistor(2, 0, 2000);
    const s = c.solve();
    expect(s.converged).toBe(true);
    expect(s.voltage(1)).toBeCloseTo(9, 9);
    expect(s.voltage(2)).toBeCloseTo(6, 6);
    expect(s.sourceCurrent(src)).toBeCloseTo(3e-3, 9);
  });

  it('applies the series resistance of a real source (battery sag)', () => {
    const c = new MnaCircuit(1);
    const bat = c.voltageSource(1, 0, 9, 1);
    c.resistor(1, 0, 8); // 9 V / (1 + 8) Ω = 1 A
    const s = c.solve();
    expect(s.sourceCurrent(bat)).toBeCloseTo(1, 9);
    expect(s.voltage(1)).toBeCloseTo(8, 9);
  });

  it('honours current-source direction', () => {
    const c = new MnaCircuit(1);
    c.currentSource(0, 1, 2e-3); // 2 mA pushed into node 1
    c.resistor(1, 0, 1000);
    expect(c.solve().voltage(1)).toBeCloseTo(2, 6);
  });

  it('turns an LED on through a resistor (PWL model)', () => {
    // 5 V → 220 Ω → LED (Vf 2 V, Rs 10 Ω) → GND: I = 3 / 230 A
    const c = new MnaCircuit(2);
    c.voltageSource(1, 0, 5);
    c.resistor(1, 2, 220);
    const led = c.diode(2, 0, { vf: 2, rs: 10 });
    const s = c.solve();
    expect(s.converged).toBe(true);
    expect(Math.abs(s.diodeCurrent(led) - 3 / 230)).toBeLessThan(TOL);
    expect(s.voltage(2)).toBeCloseTo(2 + (10 * 3) / 230, 6);
  });

  it('keeps a reverse-biased LED off', () => {
    const c = new MnaCircuit(2);
    c.voltageSource(1, 0, 5);
    c.resistor(1, 2, 220);
    const led = c.diode(0, 2, { vf: 2, rs: 10 });
    const s = c.solve();
    expect(Math.abs(s.diodeCurrent(led))).toBeLessThan(1e-8);
    expect(s.voltage(2)).toBeCloseTo(5, 5);
  });

  it('keeps an LED off below its forward voltage', () => {
    const c = new MnaCircuit(2);
    c.voltageSource(1, 0, 1.5);
    c.resistor(1, 2, 220);
    const led = c.diode(2, 0, { vf: 2, rs: 10 });
    expect(Math.abs(c.solve().diodeCurrent(led))).toBeLessThan(1e-8);
  });

  it('resolves parallel LEDs with different Vf (only the lower one conducts)', () => {
    const c = new MnaCircuit(2);
    c.voltageSource(1, 0, 5);
    c.resistor(1, 2, 100);
    const red = c.diode(2, 0, { vf: 1.8, rs: 5 });
    const blue = c.diode(2, 0, { vf: 3.0, rs: 5 });
    const s = c.solve();
    expect(s.converged).toBe(true);
    expect(s.diodeCurrent(red)).toBeCloseTo(3.2 / 105, 7); // off LED leaks ~2 nA
    expect(Math.abs(s.diodeCurrent(blue))).toBeLessThan(1e-8);
  });

  it('gives floating nets a defined voltage via GMIN instead of failing', () => {
    const c = new MnaCircuit(3);
    c.voltageSource(1, 0, 5);
    c.resistor(2, 3, 1000); // island not connected to anything
    const s = c.solve();
    expect(s.voltage(2)).toBe(0);
    expect(s.voltage(3)).toBe(0);
  });

  it('rejects nets outside the circuit and invalid values', () => {
    const c = new MnaCircuit(1);
    expect(() => c.resistor(1, 2, 10)).toThrow(RangeError);
    expect(() => c.resistor(1, 0, 0)).toThrow(RangeError);
    expect(() => c.conductance(1, 0, -1)).toThrow(RangeError);
  });

  it('clear() drops elements so the circuit can be restamped', () => {
    const c = new MnaCircuit(1);
    c.voltageSource(1, 0, 5);
    c.clear();
    c.voltageSource(1, 0, 3);
    expect(c.solve().voltage(1)).toBeCloseTo(3, 9);
  });
});

describe('MnaCircuit branch elements', () => {
  it('voltageSource supplyFrom draws the output current from another net (linear regulator)', () => {
    // 9 V battery (1 Ω) → regulator input (net 1); regulator 5 V output (net 2) → 50 Ω load
    const c = new MnaCircuit(2);
    const bat = c.voltageSource(1, 0, 9, 1);
    const reg = c.voltageSource(2, 0, 5, 0, { supplyFrom: 1 });
    c.resistor(2, 0, 50);
    const s = c.solve();
    expect(s.voltage(2)).toBeCloseTo(5, 9);
    expect(s.sourceCurrent(reg)).toBeCloseTo(0.1, 9);
    expect(s.sourceCurrent(bat)).toBeCloseTo(0.1, 9); // same current flows from the battery
    expect(s.voltage(1)).toBeCloseTo(8.9, 9);
  });

  it('transformer models a PWM-averaged bridge: Vout = d·Vin − offset, Iin = d·Iout', () => {
    const c = new MnaCircuit(2);
    const supply = c.voltageSource(1, 0, 12);
    const out = c.transformer(1, 0, 2, 0, 0.5, { offsetV: 1, seriesResistance: 0 });
    c.resistor(2, 0, 10);
    const s = c.solve();
    expect(s.voltage(2)).toBeCloseTo(5, 9); // 0.5·12 − 1
    expect(s.sourceCurrent(out)).toBeCloseTo(0.5, 9);
    expect(s.sourceCurrent(supply)).toBeCloseTo(0.25, 9); // d × Iout
  });
});

describe('snapshotSolution / restoreSolution (IT-9, ADR-027)', () => {
  /** RC + diode + inductor circuit, solved for one 1 µs step: a solution with every reading kind. */
  function solveRc(): { circuit: MnaCircuit; state: ReactiveState; solution: MnaSolution } {
    const c = new MnaCircuit(3);
    c.voltageSource(1, 0, 5);
    c.resistor(1, 2, 100);
    const led = c.diode(2, 0, { vf: 2, rs: 10 });
    const state: ReactiveState = { volts: 0, amps: 0 };
    c.capacitor(2, 0, 1e-6, state);
    c.inductor(2, 3, 1e-3, { volts: 0, amps: 0 }, { seriesResistance: 0.5, emf: 0.2 });
    c.resistor(3, 0, 50);
    const s = c.solve(1e-6);
    expect(s.converged).toBe(true);
    expect(s.voltage(2)).toBeGreaterThan(0);
    expect(s.diodeCurrent(led)).toBeGreaterThan(0);
    expect(Math.abs(s.sourceCurrent(0 as SourceHandle))).toBeGreaterThan(0);
    return { circuit: c, state, solution: s };
  }

  /** Every reading of a solution, in a fixed order, for whole-value comparison. */
  function readings(s: MnaSolution, netCount: number, sources: number, diodes: number, transistors: number) {
    const out: unknown[] = [s.converged, shapeOf(s)];
    for (let n = 0; n <= netCount; n++) out.push(s.voltage(n));
    for (let k = 0; k < sources; k++) out.push(s.sourceCurrent(k as SourceHandle));
    for (let k = 0; k < diodes; k++) out.push(s.diodeCurrent(k as DiodeHandle));
    for (let k = 0; k < transistors; k++) out.push(s.transistor(k as TransistorHandle));
    return out;
  }

  it('round-trips a Solution and reads it exactly like the original', () => {
    const { circuit, state, solution } = solveRc();
    // solveRc: 3 nets, 3 branches (supply + C + L), 1 diode, no transistors.
    const before = readings(solution, 3, 3, 1, 0);
    const snap = snapshotSolution(solution);
    expectPlainData(snap);
    const restored = restoreSolution(jsonRoundTrip(snap));
    expect(readings(restored, 3, 3, 1, 0)).toEqual(before);
    expect(restored).not.toBe(solution);
    // Usable as a live solution: the ledger reads identical terminal currents.
    expect(circuit.terminalCurrent(OWNER_MCU, 2, restored)).toBe(
      circuit.terminalCurrent(OWNER_MCU, 2, solution),
    );
    expect(restored.converged).toBe(solution.converged);
    expect(state.volts).toBe(0); // pure read: the stamped state is untouched
  });

  it('keeps the capture independent of later solves (no aliasing of the arrays)', () => {
    const { circuit, solution } = solveRc();
    const snap = snapshotSolution(solution);
    const v2 = solution.voltage(2);
    // Advance the circuit; neither the original solution nor the capture may move with it.
    circuit.solve(2e-6);
    expect(solution.voltage(2)).toBe(v2);
    expect(restoreSolution(snap).voltage(2)).toBe(v2);
  });

  it('round-trips an AveragedSolution and keeps aliases between phases', () => {
    const { solution } = solveRc();
    const other = solveRc().solution;
    const averaged = new AveragedSolution(solution, [
      { solution: other, duty: 0.25 },
      { solution, duty: 0.5 }, // the base reused as a part: one entry must serve both
    ]);
    const snap = snapshotSolution(averaged);
    expectPlainData(snap);
    expect((snap as { entries: unknown[] }).entries).toHaveLength(3); // averaged + base + other
    const restored = restoreSolution(jsonRoundTrip(snap)) as AveragedSolution;
    expect(restored).toBeInstanceOf(AveragedSolution);
    expect(readings(restored, 3, 3, 1, 0)).toEqual(readings(averaged, 3, 3, 1, 0));
    const phases = restored.phases();
    expect(phases[0]?.solution).toBe(phases[2]?.solution); // alias preserved
    expect(phases.map((p) => p.weight)).toEqual([0.25, 0.25, 0.5]);
  });

  it('round-trips a WeightedSolution with its accumulating totals', () => {
    const { solution } = solveRc();
    const shape = shapeOf(solution);
    if (!shape) throw new Error('expected a shaped solution');
    const weighted = new WeightedSolution(shape);
    expect(weighted.add(solution, 2e-6)).toBe(true);
    expect(weighted.add(solution, 1e-6)).toBe(true);
    const restored = restoreSolution(jsonRoundTrip(snapshotSolution(weighted))) as WeightedSolution;
    expect(restored).toBeInstanceOf(WeightedSolution);
    expect(restored.empty).toBe(false);
    expect(restored.converged).toBe(weighted.converged);
    expect(readings(restored, 3, 3, 1, 0)).toEqual(readings(weighted, 3, 3, 1, 0));
    // Accumulation continues from the captured totals, bit-identical to the original's.
    expect(restored.add(solution, 1e-6)).toBe(true);
    expect(weighted.add(solution, 1e-6)).toBe(true);
    expect(readings(restored, 3, 3, 1, 0)).toEqual(readings(weighted, 3, 3, 1, 0));
  });

  it('round-trips an empty WeightedSolution and ZERO_SOLUTION', () => {
    const empty = new WeightedSolution({ nets: 2, sources: 1, diodes: 0, transistors: 0 });
    const back = restoreSolution(snapshotSolution(empty)) as WeightedSolution;
    expect(back.empty).toBe(true);
    expect(back.converged).toBe(true);
    expect(back.voltage(1)).toBe(0);
    expect(back.transistor(0 as TransistorHandle)).toEqual({
      main: 0,
      control: 0,
      region: 'cutoff',
      power: 0,
    });

    const zero = restoreSolution(jsonRoundTrip(snapshotSolution(ZERO_SOLUTION)));
    expect(zero.converged).toBe(true);
    expect(zero.voltage(0)).toBe(0);
    expect(shapeOf(zero)).toEqual({ nets: 0, sources: 0, diodes: 0, transistors: 0 });
  });

  it('rejects foreign solutions and malformed records', () => {
    const foreign: MnaSolution = {
      converged: true,
      voltage: () => 0,
      sourceCurrent: () => 0,
      diodeCurrent: () => 0,
      transistor: () => ({ main: 0, control: 0, region: 'cutoff', power: 0 }),
    };
    expect(() => snapshotSolution(foreign)).toThrow(TypeError);
    expect(() => restoreSolution(null)).toThrow(TypeError);
    expect(() => restoreSolution({ kind: 'other' })).toThrow(TypeError);
    const snap = snapshotSolution(solveRc().solution) as { root: number };
    expect(() => restoreSolution({ ...snap, root: 7 })).toThrow(TypeError);
    expect(() => restoreSolution({ ...snap, entries: [] })).toThrow(TypeError);
  });

  it('fails fast on a cyclic entry graph instead of recursing forever', () => {
    const { solution } = solveRc();
    const snap = snapshotSolution(solution) as { kind: string; entries: unknown[]; root: number };
    const entry = (snap.entries[0] ?? {}) as Record<string, unknown>;
    snap.entries[0] = {
      ...entry,
      kind: 'averaged',
      base: 0,
      parts: [{ solution: 0, duty: 0.5 }],
    };
    expect(() => restoreSolution(snap)).toThrow(TypeError);
  });
});

describe('MnaCircuit.exportState / importState (IT-9, ADR-027)', () => {
  /** Mixed circuit: every stamp kind, two reactive branches, a MOSFET, and three owner segments. */
  function build(): { c: MnaCircuit; cap: ReactiveState; ind: ReactiveState; device: TransistorHandle } {
    const c = new MnaCircuit(3);
    c.beginOwner(OWNER_MCU);
    c.voltageSource(1, 0, 5);
    c.beginOwner(0);
    c.resistor(1, 2, 100);
    c.currentSource(0, 2, 1e-6);
    c.diode(2, 0, { vf: 2, rs: 10 });
    const cap: ReactiveState = { volts: 0.1, amps: 0 };
    c.capacitor(2, 0, 1e-6, cap, { esr: 0.5 });
    const ind: ReactiveState = { volts: 0, amps: 0 };
    c.inductor(2, 3, 1e-3, ind, { seriesResistance: 0.5, emf: 0.2 });
    c.beginOwner(1);
    const device = c.mosfet(3, 1, 0, { polarity: 'n', vth: 1.5, k: 0.5, gateScale: 0.5 });
    c.resistor(3, 0, 50);
    return { c, cap, ind, device };
  }

  /** The reference scheme the run walker uses: one key per owner+field, here per state object. */
  function refFor(cap: ReactiveState, ind: ReactiveState): (rs: ReactiveState) => string {
    return (rs) => (rs === cap ? 'comp-0:cap' : rs === ind ? 'comp-0:ind' : 'stray');
  }

  function resolveFor(cap: ReactiveState, ind: ReactiveState): (ref: string) => ReactiveState {
    return (ref) => (ref === 'comp-0:cap' ? cap : ind);
  }

  /** What the generic walker does on restore: writes the captured values into the fresh object. */
  function walkerCopy(from: ReactiveState, to: ReactiveState): void {
    to.volts = from.volts;
    to.amps = from.amps;
    to.history = from.history ? { value: from.history.value, h: from.history.h } : undefined;
  }

  /** Solves four 1 µs steps: warm starts, integration history and the LU cache all populated. */
  function warm(c: MnaCircuit, device: TransistorHandle): MnaSolution {
    let s = c.solve(1e-6);
    for (let i = 0; i < 3; i++) {
      c.commit(s, 1e-6);
      s = c.solve(1e-6);
    }
    expect(s.transistor(device).region).not.toBe('cutoff');
    return s;
  }

  /** Circuit-wide readings of one continued solve. */
  function circuitReadings(c: MnaCircuit, s: MnaSolution): unknown[] {
    const out: unknown[] = [s.converged, JSON.stringify(shapeOf(s)), c.reactiveCount];
    for (let n = 0; n <= 3; n++) out.push(s.voltage(n));
    for (let k = 0; k < 3; k++) out.push(s.sourceCurrent(k as SourceHandle));
    for (let k = 0; k < 2; k++) out.push(s.transistor(k as TransistorHandle));
    return out;
  }

  /** Elements the ledger reports per owner, for proving nothing was restamped. */
  function ledger(c: MnaCircuit, owner: number): unknown[] {
    return c.elementsOf(owner).map((el) => ({ ...el }));
  }

  it('exports explicit typed records: no functions, no typed arrays, JSON-cloneable', () => {
    const { c, cap, ind, device } = build();
    warm(c, device);
    const ref = refFor(cap, ind);
    const state = c.exportState(ref);
    expectPlainData(state);
    expect(jsonRoundTrip(state)).toEqual(state);
    const typed = state as MnaCircuitState;
    expect(typed.version).toBe(1);
    expect(typed.netCount).toBe(3);
    expect(typed.sources).toHaveLength(3);
    expect(typed.reactive).toEqual([1, 2]); // capacitor and inductor branch indices
    expect(typed.sources[1]?.reactive).toEqual({ kind: 'C', farads: 1e-6, esr: 0.5, ref: 'comp-0:cap' });
    expect(typed.sources[2]?.reactive).toMatchObject({ kind: 'L', ref: 'comp-0:ind' });
    expect(typed.devices[0]?.kind).toBe('mosfet');
    expect(typed.segments).toHaveLength(3);
    expect(typed.regions).toHaveLength(1);
    const point = typed.devicePoints[0];
    expect(point && point.vgs).toBeGreaterThan(0);
    // Capture is a pure read: the same capture twice gives the same record.
    expect(c.exportState(ref)).toEqual(state);
  });

  it('rejects a ref callback that returns no key', () => {
    const { c } = build();
    expect(() => c.exportState(() => '')).toThrow(TypeError);
  });

  it('restores into a fresh build without restamping and continues bit-identically', () => {
    const a = build();
    warm(a.c, a.device);
    const state = a.c.exportState(refFor(a.cap, a.ind));
    expect(a.cap.volts).not.toBe(0.1); // the run drifted the stamped state
    expect(a.cap.history).toBeDefined();

    // Fresh build (what `buildRun` produces), then restore in place.
    const b = build();
    const resolved: string[] = [];
    b.c.importState(jsonRoundTrip(state), (ref) => {
      resolved.push(ref);
      return resolveFor(b.cap, b.ind)(ref);
    });
    expect(resolved).toEqual(['comp-0:cap', 'comp-0:ind']);
    expect(b.c.reactiveCount).toBe(2);

    // The binding is by identity: re-exporting finds the freshly built part's own objects.
    const rebound: ReactiveState[] = [];
    b.c.exportState((rs) => {
      rebound.push(rs);
      return 'x';
    });
    expect(rebound).toContain(b.cap);
    expect(rebound).toContain(b.ind);

    // The owner walker restores the state values in place (its half of the contract).
    walkerCopy(a.cap, b.cap);
    walkerCopy(a.ind, b.ind);

    // Nothing was restamped: owner segments and ledger elements came back verbatim.
    expect(b.c.ownerIds()).toEqual(a.c.ownerIds());
    expect(ledger(b.c, OWNER_MCU)).toEqual(ledger(a.c, OWNER_MCU));
    expect(ledger(b.c, 0)).toEqual(ledger(a.c, 0));
    expect(ledger(b.c, 1)).toEqual(ledger(a.c, 1));

    // Continuing from the restore matches continuing the original, bit for bit.
    const nextA = a.c.solve(1e-6);
    const nextB = b.c.solve(1e-6);
    expect(circuitReadings(b.c, nextB)).toEqual(circuitReadings(a.c, nextA));

    // The reactive alias is live: committing writes into the part-owned object itself.
    const voltsBefore = b.cap.volts;
    b.c.commit(nextB, 1e-6);
    expect(b.cap.volts).not.toBe(voltsBefore);
  });

  it('matches a straight run across a mid-run checkpoint through solve/commit sequences', () => {
    const original = build();
    original.c.solve(1e-6);
    const mid = original.c.solve(1e-6);
    const snapshot = {
      circuit: original.c.exportState(refFor(original.cap, original.ind)),
      solution: snapshotSolution(mid),
    };

    const fresh = build();
    fresh.c.importState(jsonRoundTrip(snapshot.circuit), resolveFor(fresh.cap, fresh.ind));
    // No commit ran before the checkpoint, so the stamped states are still at their initial values.
    expect(restoreSolution(jsonRoundTrip(snapshot.solution)).voltage(2)).toBe(mid.voltage(2));

    // Two more steps on both: solve, commit, solve — the bit-identical continuation of ADR-027.
    const step = (c: MnaCircuit): MnaSolution => {
      const s = c.solve(1e-6);
      c.commit(s, 1e-6);
      return c.solve(1e-6);
    };
    expect(circuitReadings(fresh.c, step(fresh.c))).toEqual(circuitReadings(original.c, step(original.c)));
    expect(fresh.cap.volts).toBe(original.cap.volts);
    expect(fresh.cap.amps).toBe(original.cap.amps);
    expect(fresh.ind.history).toEqual(original.ind.history);
  });

  it('shares one key across branches that share a ReactiveState', () => {
    const shared: ReactiveState = { volts: 0, amps: 0 };
    const c = new MnaCircuit(2);
    c.voltageSource(1, 0, 3);
    c.capacitor(1, 0, 1e-6, shared);
    c.capacitor(1, 0, 2e-6, shared);
    c.solve(1e-6);
    let asked = 0;
    const state = c.exportState((rs) => {
      expect(rs).toBe(shared);
      asked++;
      return 'same';
    });
    expect(asked).toBe(1); // asked once per distinct state object
    expect((state as MnaCircuitState).sources.map((b) => b.reactive?.ref ?? null)).toEqual([
      null,
      'same',
      'same',
    ]);

    const other: ReactiveState = { volts: 0, amps: 0 };
    const fresh = new MnaCircuit(2);
    fresh.voltageSource(1, 0, 3);
    fresh.capacitor(1, 0, 1e-6, other);
    fresh.capacitor(1, 0, 2e-6, other);
    const calls: string[] = [];
    fresh.importState(state, (ref) => {
      calls.push(ref);
      return other;
    });
    expect(calls).toEqual(['same']); // resolved once, both branches bound to the same object
    expect(fresh.reactiveCount).toBe(2);
    expect(circuitReadings(fresh, fresh.solve(1e-6))).toEqual(circuitReadings(c, c.solve(1e-6)));
  });

  it('fails fast on malformed state and mismatched circuits, leaving the circuit intact', () => {
    const original = build();
    const state = original.c.exportState(refFor(original.cap, original.ind));
    const other = new MnaCircuit(4);
    expect(() => other.importState(state, () => ({ volts: 0, amps: 0 }))).toThrow(RangeError);
    expect(() => original.c.importState({ kind: 'not-a-circuit' }, () => original.cap)).toThrow(TypeError);
    expect(() => original.c.importState(null, () => original.cap)).toThrow(TypeError);

    const fresh = build();
    const resolve = resolveFor(fresh.cap, fresh.ind);
    const before = fresh.c.exportState(refFor(fresh.cap, fresh.ind));
    expect(() => fresh.c.importState(state, () => undefined as unknown as ReactiveState)).toThrow(TypeError);
    expect(() => fresh.c.importState({ ...(state as object), reactive: [0] }, resolve)).toThrow(TypeError);
    expect(() => fresh.c.importState({ ...(state as object), segments: null }, resolve)).toThrow(TypeError);
    expect(() => fresh.c.importState({ ...(state as object), devices: [{ kind: 'bjt' }] }, resolve)).toThrow(
      TypeError,
    );
    // Atomic: every failed import left the fresh circuit exactly as built.
    expect(fresh.c.exportState(refFor(fresh.cap, fresh.ind))).toEqual(before);
    expect(fresh.c.solve().converged).toBe(true);
  });

  it('drops only the rebuildable LU/work cache: the first solve after import re-factors exactly', () => {
    const a = build();
    warm(a.c, a.device);
    const state = a.c.exportState(refFor(a.cap, a.ind));
    // The live circuit solves again reusing its factors; the restored one re-factors from scratch.
    const live = a.c.solve(1e-6);
    const fresh = build();
    fresh.c.importState(jsonRoundTrip(state), resolveFor(fresh.cap, fresh.ind));
    walkerCopy(a.cap, fresh.cap);
    walkerCopy(a.ind, fresh.ind);
    const restored = fresh.c.solve(1e-6);
    expect(circuitReadings(fresh.c, restored)).toEqual(circuitReadings(a.c, live));
  });
});
