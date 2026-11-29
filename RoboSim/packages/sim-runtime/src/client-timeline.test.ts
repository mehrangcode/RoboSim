import { describe, expect, it } from 'vitest';
import { SimClient } from './client.js';
import type { WorkerToMain } from './protocol.js';
import { SnapshotEncoder } from './snapshot-codec.js';
import { packSnapshot } from './snapshot-channel.js';

const SCENE: WorkerToMain = {
  type: 'loaded',
  scene: {
    scenario: 'button',
    title: 'Button + LED',
    kind: 'bench',
    parts: [],
    pins: ['D2', 'D13'],
    staticFindings: [],
    serial: false,
    code: [],
    project: {} as never,
  },
  seed: 1,
  engineVersion: 'test',
  replaying: 0,
};

/** A client fed by a shared encoder, like a worker would. */
function feed(client: SimClient, encoder: SnapshotEncoder, hot: Record<string, unknown>) {
  const encoded = encoder.encode(hot);
  // The worker always posts new dictionary entries before the snapshot that needs them.
  if (encoded.delta) client.receive({ type: 'dict', delta: encoded.delta });
  const buffer = packSnapshot(encoded.count, encoded.values, encoded.tags);
  return client.receive({ type: 'snapshot', buffer });
}

const frame = (simTime: number, extra: Record<string, unknown> = {}) => ({
  seq: 0,
  simTime,
  rtf: 1,
  running: false,
  parts: {},
  pins: {},
  ...extra,
});

describe('SimClient time travel (IT-9)', () => {
  it('drops a view frame of a superseded generation and a live frame while viewing', () => {
    const client = new SimClient();
    const encoder = new SnapshotEncoder();
    client.receive(SCENE);
    feed(client, encoder, frame(1));
    expect(client.liveFrame?.simTime).toBe(1);

    // Settle generation 7.
    client.receive({ type: 'seeked', slice: 300, exact: true, via: 'keyframe', ms: 5, generation: 7 });
    expect(client.viewing).toMatchObject({ slice: 300, generation: 7 });
    expect(client.seekProgress).toBeNull();
    // A frame of the right generation is accepted.
    expect(feed(client, encoder, frame(0.3, { view: 7 }))).toBe(true);
    expect(client.frame?.simTime).toBe(0.3);
    // A live (untagged) frame while viewing is stale: dropped, live endpoint frozen.
    expect(feed(client, encoder, frame(5))).toBe(false);
    expect(client.frame?.simTime).toBe(0.3);
    expect(client.liveFrame?.simTime).toBe(1);
    // A frame of an older generation is stale too.
    expect(feed(client, encoder, frame(0.2, { view: 6 }))).toBe(false);

    // Back to live: only untagged frames count now.
    client.receive({ type: 'live', slice: 1 });
    expect(client.viewing).toBeNull();
    expect(feed(client, encoder, frame(0.3, { view: 7 }))).toBe(false);
    expect(feed(client, encoder, frame(1.1))).toBe(true);
    expect(client.liveFrame?.simTime).toBe(1.1);
  });

  it('tracks timeline ticks and seek progress separately from fast-forward progress', () => {
    const client = new SimClient();
    client.receive(SCENE);
    client.receive({ type: 'timeline', endSlice: 12_000, keyframes: [300, 600, 900] });
    expect(client.timeline).toEqual({ endSlice: 12_000, keyframes: [300, 600, 900] });
    client.receive({ type: 'progress', task: 'seek', done: 100, total: 900 });
    expect(client.seekProgress).toEqual({ done: 100, total: 900 });
    expect(client.fastForward).toBeNull();
    client.receive({ type: 'progress', task: 'seek', done: 900, total: 900 });
    expect(client.seekProgress).toBeNull();
    // IT-8 fast-forward progress stays on its own slot.
    client.receive({ type: 'progress', done: 5, total: 10 });
    expect(client.fastForward).toEqual({ done: 5, total: 10 });
    expect(client.seekProgress).toBeNull();
  });

  it('records only live frames in history and previews sampled past state', () => {
    const client = new SimClient();
    const encoder = new SnapshotEncoder();
    client.receive(SCENE);
    feed(client, encoder, frame(0, { parts: { led: { currentMa: 0 } } }));
    feed(client, encoder, frame(0.2, { parts: { led: { currentMa: 20 } } }));
    feed(client, encoder, frame(0.4, { parts: { led: { currentMa: 40 } } }));
    expect(client.history.length).toBeGreaterThanOrEqual(3);
    // While viewing, no view frame enters the history.
    client.receive({ type: 'seeked', slice: 200, exact: true, via: 'keyframe', ms: 1, generation: 1 });
    const count = client.history.length;
    feed(client, encoder, frame(0.15, { view: 1, parts: { led: { currentMa: 15 } } }));
    expect(client.history.length).toBe(count);
    // The preview comes from the nearest recorded live sample at or before the slice; the view
    // frame at 150 ms never entered the history, so 200 ms (20 mA) is still the nearest.
    const preview = client.previewAt(210);
    expect((preview?.parts['led'] as { currentMa: number }).currentMa).toBe(20);
    expect(client.previewAt(150)).toMatchObject({ parts: { led: { currentMa: 0 } } });
  });

  it('fork trims recorded histories at the fork slice', () => {
    const client = new SimClient();
    const encoder = new SnapshotEncoder();
    client.receive(SCENE);
    feed(client, encoder, frame(0));
    feed(client, encoder, frame(0.5));
    feed(client, encoder, frame(1));
    client.receive({
      type: 'serial',
      chunks: [
        { slice: 100, baud: 9600, bytes: new Uint8Array([65]) },
        { slice: 900, baud: 9600, bytes: new Uint8Array([66]) },
      ],
    });
    expect(client.serialLog.chunks).toHaveLength(2);
    client.receive({ type: 'live', slice: 500, forked: true });
    expect(client.history.range?.to).toBe(500);
    expect(client.serialLog.chunks.map((c) => c.slice)).toEqual([100]);
    expect(client.serialArchive.chunks.map((c) => c.slice)).toEqual([100]);
    expect(client.viewing).toBeNull();
  });

  it('forget everything on a new load', () => {
    const client = new SimClient();
    client.receive(SCENE);
    client.receive({ type: 'timeline', endSlice: 5, keyframes: [3] });
    client.receive({ type: 'seeked', slice: 3, exact: true, via: 'replay', ms: 1, generation: 2 });
    client.receive(SCENE);
    expect(client.timeline).toBeNull();
    expect(client.viewing).toBeNull();
    expect(client.history.length).toBe(0);
    expect(client.liveFrame).toBeNull();
  });
});
