import { describe, expect, it } from 'vitest';
import { RegisterPort } from './registers.js';

/** Single-byte register space that records writes. */
class Space {
  readonly ram = new Uint8Array(0x100);
  read(register: number): number {
    return this.ram[register] ?? 0;
  }
  write(register: number, value: number): void {
    this.ram[register] = value;
  }
}

describe('RegisterPort checkpoint', () => {
  it('captures and restores the pointer latch in place', () => {
    const space = new Space();
    const port = new RegisterPort(space);
    port.begin(false);
    port.write(0x10, 0); // pointer → 0x10
    port.write(0xff, 0); // write 0xff at 0x10, pointer → 0x11
    port.begin(false);
    port.write(0x20, 0); // pointer → 0x20

    const checkpoint = port.snapshotState();

    // Advance the live port, then restore the captured latch.
    port.begin(false);
    port.write(0x30, 0);
    port.restoreState(checkpoint);

    expect(port.register).toBe(0x20);
    // The next access uses the restored pointer again.
    expect(port.read(0)).toBe(space.ram[0x20]);
  });

  it('round-trips through a fresh port that shares the register space', () => {
    const space = new Space();
    space.ram[0x42] = 0xaa;
    const source = new RegisterPort(space);
    source.begin(true);
    source.read(0); // start at 0, read, pointer → 1
    source.begin(false);
    source.write(0x42, 0); // pointer → 0x42
    const checkpoint = source.snapshotState();

    const target = new RegisterPort(space);
    target.restoreState(checkpoint);
    expect(target.register).toBe(0x42);
    expect(target.read(0)).toBe(0xaa);
  });
});
