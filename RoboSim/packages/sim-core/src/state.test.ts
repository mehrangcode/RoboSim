import { describe, expect, it } from 'vitest';
import { captureFields, restoreFields } from './state.js';

class Model {
  reactive = { amps: 1, volts: 2 };
  readings = new Float64Array([1, -0, Infinity]);
  queue = [{ at: 3 }];
  last = new Map([['P0', 1]]);
  active = new Set(['P0']);
}

describe('checkpoint fields', () => {
  it('copies state, restores into existing objects, and is reusable', () => {
    const source = new Model();
    const checkpoint = captureFields(source);
    source.reactive.amps = 4;
    source.readings[0] = 8;
    const sourceEvent = source.queue[0];
    if (!sourceEvent) throw new Error('Missing fixture event');
    sourceEvent.at = 5;
    source.last.clear();
    const target = new Model();
    const { reactive, readings, queue, last, active } = target;
    target.reactive.amps = 7;
    target.readings.fill(0);
    target.queue.push({ at: 8 });
    target.active.clear();
    restoreFields(target, checkpoint);
    expect(target.reactive).toBe(reactive);
    expect(target.readings).toBe(readings);
    expect(target.queue).toBe(queue);
    expect(target.last).toBe(last);
    expect(target.active).toBe(active);
    expect(target).toEqual(new Model());
    const targetEvent = target.queue[0];
    if (!targetEvent) throw new Error('Missing restored fixture event');
    targetEvent.at = 100;
    restoreFields(target, checkpoint);
    expect(target.queue).toEqual([{ at: 3 }]);
  });

  it('rejects closures and unregistered class instances', () => {
    expect(() => captureFields({ cb: () => null })).toThrow(/cb/);
    expect(() => captureFields({ unknown: new Model() })).toThrow(/unknown/);
    expect(() => captureFields({ external: new Map([['part', new Model()]]) })).toThrow(/external/);
  });

  it('retains explicitly omitted bindings and restores registered helpers in place', () => {
    class Helper {
      constructor(public value: number) {}
      snapshotState(): number {
        return this.value;
      }
      restoreState(state: unknown): void {
        this.value = state as number;
      }
    }
    const checkpoint = captureFields({ fn: () => 0, helper: new Helper(4) }, ['fn']);
    const fn = () => 1;
    const helper = new Helper(0);
    const target = { fn, helper };
    restoreFields(target, checkpoint);
    expect(target.fn).toBe(fn);
    expect(target.helper).toBe(helper);
    expect(helper.value).toBe(4);
  });
});
