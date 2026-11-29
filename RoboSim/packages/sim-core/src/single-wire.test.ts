import { describe, expect, it } from 'vitest';
import { OpenDrainWatch } from './single-wire.js';

describe('OpenDrainWatch checkpoint', () => {
  it('captures the low-since latch and restores it in place', () => {
    const watch = new OpenDrainWatch();
    expect(watch.edge(0, 0.005)).toEqual({ kind: 'fall', time: 0.005 });
    expect(watch.low).toBe(true);

    const checkpoint = watch.snapshotState();
    // Release live, so the captured "still low" state is what restore must bring back.
    const live = watch.edge(1, 0.009);
    expect(live?.kind).toBe('release');
    expect(watch.low).toBe(false);

    watch.restoreState(checkpoint);
    expect(watch.low).toBe(true);
    // A release now measures from the restored fall time, as if it had never let go.
    const released = watch.edge(1, 0.02);
    expect(released?.kind).toBe('release');
    if (released?.kind === 'release') expect(released.lowFor).toBeCloseTo(0.015, 12);
  });

  it('round-trips into a fresh watch', () => {
    const source = new OpenDrainWatch();
    source.mode('output', 0, 0.001);
    const checkpoint = source.snapshotState();
    const target = new OpenDrainWatch();
    target.restoreState(checkpoint);
    expect(target.low).toBe(true);
    const released = target.edge(1, 0.004);
    expect(released?.kind).toBe('release');
    if (released?.kind === 'release') expect(released.lowFor).toBeCloseTo(0.003, 12);
  });
});
