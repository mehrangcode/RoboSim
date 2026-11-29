import { describe, expect, it } from 'vitest';
import { SafetyMonitor, Simulation, type DamageRecord, type Finding, type RuntimeRule } from '../index.js';
import { Resistor } from '../../test/fixtures.js';

/** Error condition on `r1` from 20 ms on, sustained 50 ms (latches at slice 70), damaging it. */
const overheat: RuntimeRule = {
  id: 'SAF-TEST',
  kind: 'runtime',
  check: ({ simTime }) =>
    simTime >= 0.02 - 1e-9
      ? [
          {
            ruleId: 'SAF-TEST',
            severity: 'error',
            componentIds: ['r1'],
            wireIds: [],
            pinIds: [],
            messageKey: 'safety:SAF-TEST',
            params: {},
            learnMoreSlug: 'saf-test',
            key: 'SAF-TEST:r1',
            sustainS: 0.05,
            damage: { componentIds: ['r1'], reason: 'too hot' },
          },
        ]
      : [],
};

function setup(onFinding?: (f: Finding) => void): { sim: Simulation; monitor: SafetyMonitor } {
  const sim = new Simulation({
    netCount: 1,
    seed: 1,
    components: [{ id: 'r1', model: new Resistor(), pins: { a: 1, b: 0 }, props: { ohms: 100 } }],
  });
  const monitor = new SafetyMonitor(
    sim,
    { parts: [], mcuPins: [], netCount: 1 } as never,
    null,
    [overheat],
    onFinding,
  );
  sim.addObserver(monitor);
  return { sim, monitor };
}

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

describe('SafetyMonitor checkpoint state (IT-9, ADR-027)', () => {
  it('captures plain data with no functions, as a pure read', () => {
    const { sim, monitor } = setup();
    sim.run(30); // mid-sustain: pending, nothing latched
    const first = monitor.snapshotState();
    assertPlainData(first);
    const before = { findings: monitor.findings(), pending: monitor.pending() };
    const second = monitor.snapshotState();
    expect(second).toEqual(first); // capture does not mutate
    expect(monitor.findings()).toEqual(before.findings);
    expect(monitor.pending()).toEqual(before.pending);
  });

  it('capture is isolated: mutating the snapshot never reaches the monitor', () => {
    const { sim, monitor } = setup();
    sim.run(30);
    const snap = monitor.snapshotState() as { since: [string, number][] };
    const json = JSON.stringify(monitor.snapshotState());
    const first = snap.since[0] as [string, number];
    first[1] = -999;
    snap.since.push(['injected', 0]);
    expect(JSON.stringify(monitor.snapshotState())).toBe(json);
  });

  it('a restored monitor continues bit-identically from a mid-sustain capture', () => {
    const a = setup();
    const aRecords: DamageRecord[] = [];
    a.monitor.onDamage((r) => aRecords.push(r));
    a.sim.run(30); // pending since 20 ms, latch due at slice 70
    const snap = a.monitor.snapshotState();
    a.sim.run(170); // straight reference run to slice 200

    const b = setup();
    const bRecords: DamageRecord[] = [];
    b.monitor.onDamage((r) => bRecords.push(r));
    b.sim.run(30);
    b.monitor.restoreState(snap);
    b.sim.run(170);

    // If `since` were lost the latch would move past slice 70; if `lastRun` were lost nothing changes —
    // equality of every observable is the point.
    expect(b.monitor.findings()).toEqual(a.monitor.findings());
    expect(b.monitor.pending()).toEqual(a.monitor.pending());
    expect(bRecords).toEqual(aRecords);
    expect(bRecords).toHaveLength(1);
    expect(bRecords[0]?.slice).toBe(70);
  });

  it('a latched finding is carried: no re-latch, no second damage, no duplicate onFinding', () => {
    const a = setup();
    const aRecords: DamageRecord[] = [];
    a.monitor.onDamage((r) => aRecords.push(r));
    a.sim.run(100); // latched at slice 70
    const snap = a.monitor.snapshotState();
    a.sim.run(100);

    let findings = 0;
    const b = setup(() => findings++);
    const bRecords: DamageRecord[] = [];
    b.monitor.onDamage((r) => bRecords.push(r));
    b.sim.run(100);
    b.monitor.restoreState(snap);
    b.sim.run(100);

    expect(b.monitor.findings()).toEqual(a.monitor.findings());
    expect(bRecords).toEqual(aRecords); // exactly one, from before the capture
    expect(findings).toBe(1); // the fresh instance latched once pre-restore, never again
  });

  it('restore preserves fresh damage listeners: they fire for latches after the restore', () => {
    const a = setup();
    a.sim.run(30); // still pending
    const snap = a.monitor.snapshotState();

    const b = setup();
    const records: DamageRecord[] = [];
    b.monitor.onDamage((r) => records.push(r)); // registered before restore
    b.sim.run(30);
    b.monitor.restoreState(snap);
    b.sim.run(170);

    expect(records).toHaveLength(1); // the listener survived the restore and saw the latch
    expect(records[0]?.conditionKey).toBe('SAF-TEST:r1');
    expect(records[0]?.slice).toBe(70);
  });

  it('one snapshot seeds any number of isolated restores', () => {
    const a = setup();
    a.sim.run(30);
    const snap = a.monitor.snapshotState();
    const snapJson = JSON.stringify(snap);
    a.sim.run(170);

    const restoreAndRun = () => {
      const b = setup();
      const records: DamageRecord[] = [];
      b.monitor.onDamage((r) => records.push(r));
      b.sim.run(30);
      b.monitor.restoreState(snap);
      b.sim.run(170);
      return { findings: b.monitor.findings(), records };
    };
    const first = restoreAndRun();
    const second = restoreAndRun();
    expect(first.findings).toEqual(a.monitor.findings());
    expect(second.findings).toEqual(first.findings);
    expect(second.records).toEqual(first.records);
    expect(JSON.stringify(snap)).toBe(snapJson); // restore never consumes the snapshot
  });

  it('rejects corrupt state without touching the monitor', () => {
    const { sim, monitor } = setup();
    sim.run(30);
    const pendingBefore = monitor.pending();
    for (const bad of [
      null,
      42,
      {},
      { since: [], latched: [], lastRun: [], open: {} },
      { since: [['k', 'not-a-number']], latched: [], lastRun: [], open: [] },
      { since: [], latched: [['k', null]], lastRun: [], open: [] },
      { since: [], latched: [], lastRun: [['k', { time: 1, conditions: [{}] }]], open: [] },
    ]) {
      expect(() => monitor.restoreState(bad)).toThrow(TypeError);
    }
    expect(monitor.pending()).toEqual(pendingBefore);
  });
});
