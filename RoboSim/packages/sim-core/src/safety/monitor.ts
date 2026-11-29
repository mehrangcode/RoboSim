import type { AssembledCircuit } from '../circuit.js';
import type { Simulation, SliceContext, SliceObserver } from '../scheduler.js';
import { sortFindings } from './static-analyzer.js';
import type { BoardInfo, Condition, DamageRecord, Finding, PendingCondition, RuntimeRule } from './types.js';

/** Evaluate runtime rules every N slices (5 ms): far finer than any sustain window. */
const DEFAULT_EVERY_SLICES = 5;

/**
 * Runtime safety (FR-SAF-04 / FR-SIM-10): evaluates runtime rules on the live operating point, turns
 * conditions that persist for their sustain window into latched findings, and applies the damage
 * model for Errors. Findings stay latched until the simulation is reset (rebuilt).
 */
export class SafetyMonitor implements SliceObserver {
  private readonly since = new Map<string, number>();
  private readonly latched = new Map<string, Finding>();
  /** Last evaluation per rule, so periodic rules keep their conditions between evaluations. */
  private readonly lastRun = new Map<string, { time: number; conditions: readonly Condition[] }>();
  /** Conditions of the last evaluation that are not latched, by key (for {@link pending}). */
  private open = new Map<string, Condition>();
  private readonly damageListeners: ((r: DamageRecord) => void)[] = [];

  constructor(
    private readonly sim: Simulation,
    private readonly circuit: AssembledCircuit,
    private readonly board: BoardInfo | null,
    private readonly rules: readonly RuntimeRule[],
    private readonly onFinding: (f: Finding) => void = () => undefined,
    private readonly everySlices = DEFAULT_EVERY_SLICES,
  ) {}

  afterSlice(ctx: SliceContext): void {
    if (ctx.slice % this.everySlices !== 0) return;
    const conditions: Condition[] = [];
    for (const rule of this.rules) {
      const last = this.lastRun.get(rule.id);
      if (last && rule.periodS !== undefined && ctx.simTime - last.time < rule.periodS - 1e-9) {
        conditions.push(...last.conditions);
        continue;
      }
      const found = rule.check({
        sim: this.sim,
        circuit: this.circuit,
        board: this.board,
        simTime: ctx.simTime,
        solution: ctx.solution,
      });
      this.lastRun.set(rule.id, { time: ctx.simTime, conditions: found });
      conditions.push(...found);
    }
    const present = new Set<string>();
    const open = new Map<string, Condition>();
    for (const c of conditions) {
      present.add(c.key);
      if (this.latched.has(c.key)) continue;
      const start = this.since.get(c.key) ?? ctx.simTime;
      this.since.set(c.key, start);
      if (ctx.simTime - start + 1e-9 >= c.sustainS) this.latch(c, ctx, start);
      else open.set(c.key, c);
    }
    this.open = open;
    for (const key of [...this.since.keys()]) if (!present.has(key)) this.since.delete(key);
  }

  /**
   * Conditions seen at the last evaluation whose sustain window is still running (TD §18.8). A read: the
   * black box records their parts at full rate until they latch or clear.
   */
  pending(): readonly PendingCondition[] {
    return [...this.open.values()].map((c) => ({
      key: c.key,
      severity: c.severity,
      componentIds: c.componentIds,
      pins: c.pinIds,
      since: this.since.get(c.key) ?? 0,
    }));
  }

  /**
   * Calls `cb` after each latch that applied damage (FR-SIM-16), once per latch. View-only listeners: the
   * damage is already applied when they run. Returns the unsubscribe function.
   */
  onDamage(cb: (r: DamageRecord) => void): () => void {
    this.damageListeners.push(cb);
    return () => {
      const i = this.damageListeners.indexOf(cb);
      if (i >= 0) this.damageListeners.splice(i, 1);
    };
  }

  findings(): Finding[] {
    return sortFindings([...this.latched.values()]);
  }

  /**
   * In-worker checkpoint state (IT-9, ADR-027): plain data only — the rule closures and damage
   * listeners are fresh-instance wiring and are never captured. `since`, `latched`, `lastRun` and the
   * not-yet-latched `open` conditions are deep-copied as data: conditions are plain objects (their
   * optional `damage` and `params` too), so duplicating `open` entries that share objects with
   * `lastRun` is exact for everything `pending()` reads. Pure read; a snapshot seeds any number of
   * isolated restores.
   */
  snapshotState(): unknown {
    return cloneData({
      since: [...this.since],
      latched: [...this.latched],
      lastRun: [...this.lastRun].map(([id, run]) => [id, { time: run.time, conditions: run.conditions }]),
      open: [...this.open],
    });
  }

  restoreState(state: unknown): void {
    const s = asRecord(state, 'SafetyMonitor');
    const since = asEntries(s['since'], 'since');
    const latched = asEntries(s['latched'], 'latched');
    const lastRun = asEntries(s['lastRun'], 'lastRun');
    const open = asEntries(s['open'], 'open');
    const sinceMap = new Map<string, number>();
    for (const [key, value] of since) {
      if (typeof value !== 'number') throw new TypeError(`SafetyMonitor: corrupt since '${key}'`);
      sinceMap.set(key, value);
    }
    const latchedMap = new Map<string, Finding>();
    for (const [key, value] of latched) {
      if (!isPlainObject(value) || typeof value['ruleId'] !== 'string') {
        throw new TypeError(`SafetyMonitor: corrupt latch '${key}'`);
      }
      latchedMap.set(key, cloneData(value) as unknown as Finding);
    }
    const lastRunMap = new Map<string, { time: number; conditions: readonly Condition[] }>();
    for (const [key, value] of lastRun) {
      if (
        !isPlainObject(value) ||
        typeof value['time'] !== 'number' ||
        !Array.isArray(value['conditions']) ||
        value['conditions'].some((c) => !isPlainObject(c) || typeof c['key'] !== 'string')
      ) {
        throw new TypeError(`SafetyMonitor: corrupt lastRun '${key}'`);
      }
      lastRunMap.set(key, { time: value['time'], conditions: cloneData(value['conditions']) as Condition[] });
    }
    const openMap = new Map<string, Condition>();
    for (const [key, value] of open) {
      if (!isPlainObject(value) || value['key'] !== key)
        throw new TypeError(`SafetyMonitor: corrupt open '${key}'`);
      openMap.set(key, cloneData(value) as unknown as Condition);
    }
    // Everything validated: apply in place, listeners untouched.
    this.since.clear();
    for (const [key, value] of sinceMap) this.since.set(key, value);
    this.latched.clear();
    for (const [key, value] of latchedMap) this.latched.set(key, value);
    this.lastRun.clear();
    for (const [key, value] of lastRunMap) this.lastRun.set(key, value);
    this.open = openMap;
  }

  private latch(c: Condition, ctx: SliceContext, since: number): void {
    const { key: _key, sustainS: _sustain, damage, ...rest } = c;
    const f: Finding = { ...rest, kind: 'runtime' };
    this.latched.set(c.key, f);
    if (c.severity === 'error' && damage) {
      for (const id of damage.componentIds ?? []) this.sim.damageComponent(id, damage.reason);
      for (const pin of damage.pins ?? []) this.sim.damagePin(pin);
      if (this.damageListeners.length) {
        const record: DamageRecord = {
          slice: ctx.slice,
          simTime: ctx.simTime,
          componentIds: damage.componentIds ?? [],
          pins: damage.pins ?? [],
          reason: damage.reason,
          finding: f,
          conditionKey: c.key,
          conditionSince: since,
          pc: this.sim.mcu?.pc?.() ?? null,
        };
        for (const cb of this.damageListeners) cb(record);
      }
    }
    this.onFinding(f);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function asRecord(state: unknown, what: string): Record<string, unknown> {
  if (!isPlainObject(state)) throw new TypeError(`${what}: corrupt checkpoint state`);
  return state;
}

function asEntries(value: unknown, what: string): [string, unknown][] {
  if (!Array.isArray(value)) throw new TypeError(`SafetyMonitor: corrupt ${what} state`);
  return value.map((row) => {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string') {
      throw new TypeError(`SafetyMonitor: corrupt ${what} entry`);
    }
    return [row[0], row[1]];
  });
}

/** Deep copy of plain checkpoint data; refuses anything that is not data (no functions, no class instances). */
function cloneData<T>(value: T): T {
  if (typeof value === 'function') throw new TypeError('checkpoint state must not hold functions');
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => cloneData(entry)) as T;
  if (!isPlainObject(value)) throw new TypeError('checkpoint state must be plain data');
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = cloneData(entry);
  }
  return copy as T;
}
