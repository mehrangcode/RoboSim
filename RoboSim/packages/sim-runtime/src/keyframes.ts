import { stateHash } from '@robosim/sim-core';
import type { Scenario } from './scenarios.js';

/*
 * Keyframes (IT-9, TD §18.9, ADR-027): in-memory full-state checkpoints of a run, captured in the
 * worker every {@link KEYFRAME_INTERVAL_SLICES} slices at a quiescent slice boundary. A seek restores
 * the nearest keyframe at or before the target into a fresh build and re-simulates the remainder, so
 * the exact state of any moment of a 60 s run is reached within the seek budget without ever exposing
 * a checkpoint outside worker memory.
 */

/** Capture cadence (slices): the owner's ~300 ms dense-tier target for the 60 s reference window. */
export const KEYFRAME_INTERVAL_SLICES = 200;
/** Checkpoint memory cap in the worker (TD §18.9); the oldest keyframes are thinned first. */
export const KEYFRAME_BUDGET_BYTES = 48 * 1024 * 1024;
/** A due capture retries at later slice boundaries this long while the MCU has opaque work pending. */
export const KEYFRAME_QUIESCENT_RETRIES = 64;

/**
 * Retention by age behind the run's newest slice, as `[ageLimitSlices, spacingSlices]` in ascending
 * age order: inside the age limit one keyframe per spacing window is kept. The dense tier (60 s,
 * spacing 0 = keep every capture) covers the whole reference window at capture cadence (owner
 * decision); older moments thin out. A spacing of 0 never drops a capture, so captures at Pacer tick
 * offsets (gaps alternate ≈ interval ± a tick) all survive.
 */
export const KEYFRAME_RETENTION: readonly (readonly [number, number])[] = [
  [60_000, 0],
  [120_000, 1_000],
  [Infinity, 5_000],
];

/** One in-worker checkpoint. Never posted, never persisted: the state graph is not structured-cloneable. */
export interface Keyframe {
  readonly slice: number;
  /** Opaque `Simulation.snapshotState()` output (ADR-027); reused read-only across restores. */
  readonly state: unknown;
  /** Input-log entries already applied at capture (the logger cursor). */
  readonly cursor: number;
  /** Estimated memory footprint in bytes, for the retention budget. */
  readonly bytes: number;
}

/**
 * Conservative memory footprint estimate of a checkpoint state graph (NOT heap-exact, TD §18.9):
 * typed arrays count their full byte length, every object/entry pays a fixed overhead, and a graph
 * too large to walk within the work bound counts as infinity, so the retention budget always
 * degrades toward replay rather than trusting an undercount.
 */
export function estimateBytes(value: unknown): number {
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  let bytes = 0;
  let nodes = 0;
  while (stack.length > 0) {
    if (nodes >= 100_000) return Infinity; // never trust a partial walk against the memory cap
    const v = stack.pop();
    if (v == null) continue;
    if (typeof v === 'number' || typeof v === 'boolean') {
      bytes += 8;
      continue;
    }
    if (typeof v === 'string') {
      bytes += 40 + 2 * v.length;
      continue;
    }
    if (typeof v !== 'object' || seen.has(v)) continue;
    seen.add(v);
    nodes++;
    bytes += 64;
    if (ArrayBuffer.isView(v)) {
      // Buffers may be shared with the live run; counting the whole view is the conservative side.
      bytes += v.byteLength;
      continue;
    }
    if (v instanceof ArrayBuffer) {
      bytes += v.byteLength;
      continue;
    }
    if (v instanceof Map || v instanceof Set) {
      bytes += 16 * v.size;
      for (const entry of v) stack.push(entry);
      continue;
    }
    const keys = Object.keys(v);
    bytes += 16 * keys.length;
    for (const key of keys) {
      bytes += 2 * key.length;
      stack.push((v as Record<string, unknown>)[key]);
    }
  }
  return bytes;
}

/** True when the scenario's simulation declares the checkpoint contract (ADR-027). */
export function keyframingSupported(scenario: Scenario): boolean {
  const sim = scenario.circuit.sim as Partial<{
    snapshotState: unknown;
    restoreState: unknown;
    canSnapshot: unknown;
  }>;
  return typeof sim.snapshotState === 'function' && typeof sim.restoreState === 'function';
}

/**
 * Reads the scenario's full state into a keyframe. Pure read (ADR-027): capture never mutates the
 * run. Throws when the simulation refuses (an opaque MCU event despite `canSnapshot`, or a component
 * the walker cannot copy) — the caller degrades the run to replay seeks.
 */
export function captureKeyframe(scenario: Scenario, slice: number, cursor: number): Keyframe {
  const sim = scenario.circuit.sim as unknown as { snapshotState(): unknown };
  const state = sim.snapshotState();
  return { slice, state, cursor, bytes: estimateBytes(state) };
}

/**
 * Writes a keyframe into a freshly built, topologically identical scenario in place, so all closures
 * and references of the fresh build stay valid (ADR-027). Throws on any layout mismatch — a partial
 * restore leaves the scenario corrupted, so the caller must discard it and fall back to replay.
 */
export function restoreKeyframe(scenario: Scenario, keyframe: Keyframe): void {
  const sim = scenario.circuit.sim as unknown as { restoreState(state: unknown): void };
  sim.restoreState(keyframe.state);
}

/**
 * Debug self-check (TD §18.9, ADR-027): capture, restore into a fresh build, re-capture and compare
 * the state hashes. Returns true on a match; throws only when the state graph itself is unsupported
 * by `stateHash` (a planck world that still carries a registry-id function), which callers treat as
 * "not verifiable here" rather than a failed check. Tests and debug builds only — never the live path.
 */
export function selfCheckKeyframe(
  scenario: Scenario,
  keyframe: Keyframe,
  rebuild: () => Scenario,
): boolean | 'unsupported' {
  try {
    const captured = stateHash(keyframe.state);
    const target = rebuild();
    restoreKeyframe(target, keyframe);
    return stateHash(captureKeyframe(target, keyframe.slice, keyframe.cursor).state) === captured;
  } catch (e) {
    if (e instanceof TypeError && /Unsupported checkpoint state/.test(e.message)) return 'unsupported';
    throw e;
  }
}

/**
 * The run's keyframe timeline, slice-ordered. Enforces the retention tiers of
 * {@link KEYFRAME_RETENTION} and the hard memory budget by thinning the oldest keyframes first.
 */
export class KeyframeStore {
  private list: Keyframe[] = [];
  private totalBytes = 0;

  constructor(
    readonly options: {
      readonly budgetBytes?: number;
      readonly retention?: readonly (readonly [number, number])[];
    } = {},
  ) {}

  get length(): number {
    return this.list.length;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /** Captured slices, for the `timeline` message. */
  get slices(): readonly number[] {
    return this.list.map((k) => k.slice);
  }

  /** The newest captured slice, or 0 when empty. */
  get endSlice(): number {
    return this.list.at(-1)?.slice ?? 0;
  }

  /** Next due capture slice after `slice` (multiples of the interval). */
  static dueAfter(slice: number, interval = KEYFRAME_INTERVAL_SLICES): number {
    return Math.floor(slice / interval) * interval + interval;
  }

  /** The nearest keyframe at or before `slice`, or null (the seek replays from slice 0). */
  atOrBefore(slice: number): Keyframe | null {
    let lo = 0;
    let hi = this.list.length - 1;
    if (lo > hi || (this.list[lo]?.slice ?? Infinity) > slice) return null;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.list[mid]?.slice ?? Infinity) <= slice) lo = mid;
      else hi = mid - 1;
    }
    return this.list[lo] ?? null;
  }

  /** Removes one keyframe (an unsafe checkpoint that failed to restore). */
  remove(kf: Keyframe): void {
    const i = this.list.indexOf(kf);
    if (i < 0) return;
    this.totalBytes -= kf.bytes;
    this.list.splice(i, 1);
  }

  /** Fork: the future after `slice` never happened, so its keyframes go. */
  trimAfter(slice: number): void {
    while (this.list.length > 0 && (this.list.at(-1)?.slice ?? 0) > slice) {
      this.totalBytes -= this.list.at(-1)?.bytes ?? 0;
      this.list.pop();
    }
  }

  clear(): void {
    this.list = [];
    this.totalBytes = 0;
  }

  /**
   * Appends a capture (slices are monotone in a live run) and enforces retention and the budget.
   * A keyframe that alone exceeds the budget is refused rather than kept as a lone oversize entry.
   */
  add(kf: Keyframe): boolean {
    const last = this.list.at(-1);
    if (last && kf.slice <= last.slice) return false; // already covered (a re-seek never captures)
    if (kf.bytes > (this.options.budgetBytes ?? KEYFRAME_BUDGET_BYTES)) return false;
    this.list.push(kf);
    this.totalBytes += kf.bytes;
    this.enforceRetention();
    this.enforceBudget();
    return true;
  }

  /** Keeps at most one keyframe per spacing window of its age tier, newest first. */
  private enforceRetention(): void {
    const retention = this.options.retention ?? KEYFRAME_RETENTION;
    const end = this.endSlice;
    if (this.list.length < 3) return;
    const newest = this.list.at(-1);
    if (!newest) return;
    const keep = new Set<Keyframe>([newest]);
    let lastKept = end;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const kf = this.list[i];
      if (!kf) continue;
      const age = end - kf.slice;
      const tier = retention.find(([ageLimit]) => age <= ageLimit);
      const spacing = tier?.[1] ?? retention.at(-1)?.[1] ?? Infinity;
      if (i === 0 || lastKept - kf.slice >= spacing) {
        keep.add(kf);
        lastKept = kf.slice;
      }
    }
    if (keep.size === this.list.length) return;
    this.list = this.list.filter((kf) => {
      if (keep.has(kf)) return true;
      this.totalBytes -= kf.bytes;
      return false;
    });
  }

  /** Over budget: thin the oldest region first, never dropping the newest keyframe. */
  private enforceBudget(): void {
    const budget = this.options.budgetBytes ?? KEYFRAME_BUDGET_BYTES;
    // An individually oversize newest entry (refused at `add` unless it is the only one) goes too.
    while (this.totalBytes > budget && this.list.length > 0) {
      if (this.list.length === 1) {
        const only = this.list[0];
        if (only && only.bytes > budget) {
          this.totalBytes -= only.bytes;
          this.list = [];
        }
        return;
      }
      // The second-oldest goes first: the oldest stays as a coarse anchor for replay-shortening.
      const at = this.list.length > 2 ? 1 : 0;
      const dropped = this.list.splice(at, 1)[0];
      this.totalBytes -= dropped?.bytes ?? 0;
    }
  }
}
