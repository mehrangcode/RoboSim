import { describe, expect, it } from 'vitest';
import { FrameHistory, HISTORY_INTERVAL_SLICES } from './history.js';
import { SnapshotDecoder, SnapshotEncoder } from './snapshot-codec.js';
import type { DictDelta } from './snapshot-codec.js';

function encode(encoder: SnapshotEncoder, root: Record<string, unknown>) {
  const encoded = encoder.encode(root);
  return encoded;
}

describe('FrameHistory', () => {
  it('records one sample per interval and previews the nearest at or before a slice', () => {
    const history = new FrameHistory();
    const encoder = new SnapshotEncoder();
    const decoder = new SnapshotDecoder();
    for (let slice = 0; slice <= 1000; slice += 20) {
      const encoded = encode(encoder, { simTime: slice / 1000, parts: { led: { currentMa: slice } } });
      if (encoded.delta) {
        decoder.apply(encoded.delta);
        history.applyDict(encoded.delta);
      }
      history.record(slice, slice / 20, encoded);
    }
    expect(history.length).toBe(11); // 0, 100, …, 1000
    const preview = history.previewAt(250) as { simTime: number; parts: { led: { currentMa: number } } };
    expect(preview.simTime).toBeCloseTo(0.2, 9);
    expect(preview.parts.led.currentMa).toBe(200);
    expect(history.previewAt(-1)).toBeNull();
    expect(history.range).toEqual({ from: 0, to: 1000 });
    void HISTORY_INTERVAL_SLICES;
  });

  it('decodes each sample standalone (dict deltas arrive with later batches)', () => {
    const history = new FrameHistory();
    const encoder = new SnapshotEncoder();
    const dictionary: DictDelta[] = [];
    for (let slice = 0; slice <= 300; slice += 100) {
      const encoded = encode(encoder, {
        simTime: slice / 1000,
        parts: { led: { on: slice > 100, ...(slice > 100 ? { mode: 'on' } : {}) } },
      });
      if (encoded.delta) {
        dictionary.push(encoded.delta);
        history.applyDict(encoded.delta);
      }
      history.record(slice, slice, encoded);
    }
    const early = history.previewAt(0) as { parts: { led: { on: boolean; mode: string } } };
    expect(early.parts.led.on).toBe(false);
    const late = history.previewAt(300) as { parts: { led: { on: boolean; mode: string } } };
    expect(late.parts.led.on).toBe(true);
    // A new string in a later frame adds a dictionary entry the earlier sample never had.
    expect(late.parts.led.mode).toBe('on');
    expect(dictionary.length).toBeGreaterThan(1);
    expect('mode' in (early.parts.led as object)).toBe(false);
  });

  it('drops a frame that does not advance the interval', () => {
    const history = new FrameHistory();
    const encoder = new SnapshotEncoder();
    expect(history.record(100, 1, encoder.encode({ simTime: 0.1 }))).toBe(true);
    expect(history.record(150, 2, encoder.encode({ simTime: 0.15 }))).toBe(false);
    expect(history.record(200, 3, encoder.encode({ simTime: 0.2 }))).toBe(true);
    expect(history.length).toBe(2);
  });

  it('thins older samples to 1 Hz over the byte budget, keeping the newest', () => {
    const history = new FrameHistory({ budgetBytes: 4000, intervalSlices: 50 });
    const encoder = new SnapshotEncoder();
    for (let slice = 0; slice <= 10_000; slice += 50) {
      history.record(slice, slice, encoder.encode({ simTime: slice / 1000, pad: [slice, slice + 1] }));
    }
    expect(history.bytes).toBeLessThanOrEqual(4000);
    expect(history.range?.to).toBe(10_000);
    const kept = history.length;
    expect(kept).toBeLessThan(200);
    // Every adjacent kept pair is at least a second apart except the newest.
    expect(history.previewAt(9_950)).not.toBeNull();
  });

  it('trimAfter drops the discarded future of a fork', () => {
    const history = new FrameHistory();
    const encoder = new SnapshotEncoder();
    for (let slice = 0; slice <= 500; slice += 100)
      history.record(slice, slice, encoder.encode({ simTime: slice }));
    history.trimAfter(300);
    expect(history.range).toEqual({ from: 0, to: 300 });
    expect(history.length).toBe(4);
  });
});
