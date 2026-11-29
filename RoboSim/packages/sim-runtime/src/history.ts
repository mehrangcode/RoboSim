import { SnapshotDecoder, type DictDelta, type Path } from './snapshot-codec.js';

/*
 * Frame history (IT-9, TD §18.9 layer 1): the main thread keeps cheap encoded snapshots of recent
 * live frames so dragging the timeline previews a sampled past moment instantly. Samples store the
 * encoded slot values (copies); the snapshot dictionary is append-only within a load, so every sample
 * decodes with the history's own mirror of it (TD §5.8).
 */

/** One live frame sampled every 100 sim slices (10 Hz). */
export const HISTORY_INTERVAL_SLICES = 100;
/** Display history cap (TD §18.9): 24 MB, then older samples thin to 1 Hz. */
export const HISTORY_BUDGET_BYTES = 24 * 1024 * 1024;
/** Thinning keeps one sample per second of sim time once the cap is hit. */
export const HISTORY_THIN_SPACING_SLICES = 1_000;

/** One sampled live frame: the encoded slots, self-contained given the dictionary. */
export interface FrameSample {
  readonly slice: number;
  readonly seq: number;
  readonly count: number;
  readonly values: Float64Array;
  readonly tags: Uint8Array;
}

const bytesOf = (s: FrameSample): number => s.values.byteLength + s.tags.byteLength + 64;

/**
 * Ring of sampled live frames, keyed by sim slice. A sample carries hot state only; events
 * (findings, damage, faults) are not historical, so a preview built from it shows current events
 * or none — the caller decides.
 */
export class FrameHistory {
  private samples: FrameSample[] = [];
  private totalBytes = 0;
  private readonly decoder = new SnapshotDecoder();

  constructor(readonly options: { readonly budgetBytes?: number; readonly intervalSlices?: number } = {}) {}

  get length(): number {
    return this.samples.length;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /** Oldest and newest sampled slices, or null when empty. */
  get range(): { readonly from: number; readonly to: number } | null {
    const first = this.samples[0];
    const last = this.samples.at(-1);
    return first && last ? { from: first.slice, to: last.slice } : null;
  }

  /** Feeds the preview decoder the same dictionary additions the live decoder gets. */
  applyDict(delta: DictDelta): void {
    this.decoder.apply(delta);
  }

  /**
   * Appends an encoded live frame when it is due (one per interval). Frames of a past view must
   * never be recorded: they re-simulate slices already sampled or a future a fork will discard.
   */
  record(
    slice: number,
    seq: number,
    encoded: { count: number; values: Float64Array; tags: Uint8Array },
  ): boolean {
    const interval = this.options.intervalSlices ?? HISTORY_INTERVAL_SLICES;
    const last = this.samples.at(-1);
    if (last && slice < last.slice + interval) return false;
    const sample: FrameSample = {
      slice,
      seq,
      count: encoded.count,
      values: encoded.values.slice(0, encoded.count),
      tags: encoded.tags.slice(0, encoded.count),
    };
    this.totalBytes += bytesOf(sample);
    this.samples.push(sample);
    this.enforceBudget();
    return true;
  }

  /** Fork: samples after `slice` belong to a future that never happened. */
  trimAfter(slice: number): void {
    let end = this.samples.length;
    while (end > 0 && (this.samples[end - 1]?.slice ?? 0) > slice) end--;
    if (end === this.samples.length) return;
    for (let i = end; i < this.samples.length; i++)
      this.totalBytes -= bytesOf(this.samples[i] as FrameSample);
    this.samples.length = end;
  }

  clear(): void {
    this.samples = [];
    this.totalBytes = 0;
  }

  /** The nearest sample at or before `slice`, or null. */
  atOrBefore(slice: number): FrameSample | null {
    let lo = 0;
    let hi = this.samples.length - 1;
    if (lo > hi || (this.samples[lo]?.slice ?? Infinity) > slice) return null;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.samples[mid]?.slice ?? Infinity) <= slice) lo = mid;
      else hi = mid - 1;
    }
    return this.samples[lo] ?? null;
  }

  /** Preview of `slice`: the nearest sampled frame at or before it, decoded standalone. */
  previewAt(slice: number): Record<string, unknown> | null {
    const sample = this.atOrBefore(slice);
    return sample ? this.decoder.decode(sample.count, sample.values, sample.tags) : null;
  }

  /** Over budget: thin older samples to one per second, the newest always kept. */
  private enforceBudget(): void {
    const budget = this.options.budgetBytes ?? HISTORY_BUDGET_BYTES;
    if (this.totalBytes <= budget) return;
    const spacing = HISTORY_THIN_SPACING_SLICES;
    const newest = this.samples.length - 1;
    const kept: FrameSample[] = [];
    let lastKept = Infinity;
    for (let i = newest; i >= 0; i--) {
      const s = this.samples[i] as FrameSample;
      if (i === newest || lastKept - s.slice >= spacing) {
        kept.push(s);
        lastKept = s.slice;
      } else this.totalBytes -= bytesOf(s);
    }
    this.samples = kept.reverse();
  }
}

export type { Path };
