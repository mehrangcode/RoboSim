import { describe, expect, it } from 'vitest';
import type { AvrUnoCore } from '../src/index.js';
import { avrUno } from '../src/index.js';
import { CONFORMANCE_HEX } from './conformance/generated.js';
import { firmware } from './firmware.js';

/*
 * IT-9 / ADR-027: exact snapshot and restore of the avr8js machine. Capture is a pure read; restoring into a
 * freshly built core and continuing must be bit-identical to a straight run. Clock events that cannot be
 * identified (ADC conversion, EEPROM write, USART receive, TWI wire timing) are opaque: `canSnapshot()` is
 * false while one is pending, which is the quiescent-capture fallback.
 */

const core = (source: string) => avrUno.createCore(firmware(source)) as AvrUnoCore;
const coreFromHex = (hex: string): AvrUnoCore =>
  avrUno.createCore({
    format: 'ihex',
    bytes: Uint8Array.from(hex, (c) => c.charCodeAt(0)),
    sha256: 'test',
  }) as AvrUnoCore;

/** Deterministic PRNG for random capture times (mulberry32). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface MachineInternals {
  cpu: { data: Uint8Array; cycles: number; pc: number };
}
const machineOf = (c: AvrUnoCore): MachineInternals =>
  (c as unknown as { machine: MachineInternals }).machine;

/** Bit-level comparison of two cores that should be in the same state. */
function expectSameMachineState(a: AvrUnoCore, b: AvrUnoCore): void {
  const [ma, mb] = [machineOf(a), machineOf(b)];
  expect(mb.cpu.cycles).toBe(ma.cpu.cycles);
  expect(mb.cpu.pc).toBe(ma.cpu.pc);
  expect(mb.cpu.data.length).toBe(ma.cpu.data.length);
  expect(Array.from(mb.cpu.data)).toEqual(Array.from(ma.cpu.data));
  const pinsA = [...a.pinOutputs()].map(([pin, out]) => [pin, out.mode, out.level, out.pwm ?? null]);
  const pinsB = [...b.pinOutputs()].map(([pin, out]) => [pin, out.mode, out.level, out.pwm ?? null]);
  expect(pinsB).toEqual(pinsA);
  // The full state hash of the TD self-check: identical snapshots mean identical timers, interrupt queue,
  // pending clock events, peripheral fields, EEPROM and queues.
  if (a.canSnapshot() && b.canSnapshot()) expect(b.snapshotState()).toEqual(a.snapshotState());
}

/** Runs to `targetCycle`, then drifts forward until no opaque clock event is pending (quiescent capture). */
function runToQuiescent(c: AvrUnoCore, targetCycle: number): number {
  c.run(targetCycle);
  for (let guard = 0; guard < 200 && !c.canSnapshot(); guard++) c.run(c.cycle + 500);
  if (!c.canSnapshot()) throw new Error('no quiescent capture point within 100k cycles');
  return c.cycle;
}

// Timer0 fast PWM on D6 at 25 % duty: a timer clock event is pending almost all the time.
const BLINK_PWM = `
  ldi r16, 0x40
  out 0x0a, r16
  ldi r16, 0x83
  out 0x24, r16
  ldi r16, 63
  out 0x27, r16
  ldi r16, 0x03
  out 0x25, r16
halt: rjmp halt
`;

// Plain software blink: no peripheral clock events at all.
const BLINK_SOFTWARE = `
  ldi r16, 0x20
  out 0x04, r16
loop:
  out 0x03, r16
  ldi r17, 200
wait:
  dec r17
  brne wait
  rjmp loop
`;

// Transmits 0x55 back to back: a restorable USART frame is pending almost all the time (no receiver).
const SERIAL_TX = `
  ldi r16, 0x08
  sts 0xC1, r16          ; UCSR0B: TXEN0
loop:
  ldi r17, 0x55
  sts 0xC6, r17          ; UDR0
wait:
  lds r18, 0xC0          ; UCSR0A
  sbrs r18, 5            ; UDRE0?
  rjmp wait
  rjmp loop
`;

// USART echo: sends back byte + 1 for every received byte (default UBRR 0).
const SERIAL_ECHO = `
  ldi r16, 0x18
  sts 0xC1, r16
loop:
  lds r17, 0xC0
  sbrs r17, 7
  rjmp loop
  lds r18, 0xC6
  inc r18
  sts 0xC6, r18
  rjmp loop
`;

describe('AvrUnoCore.canSnapshot', () => {
  it('is true on a fresh core and quiescent runs, false while an opaque event is pending', () => {
    const c = core(BLINK_SOFTWARE);
    expect(c.canSnapshot()).toBe(true);
    c.run(10_000);
    expect(c.canSnapshot()).toBe(true);
  });

  it('is false during an ADC conversion and true again afterwards', () => {
    const c = core(`
      ldi r16, 0x40
      sts 0x7C, r16          ; ADMUX: AVcc, channel 0
      ldi r16, 0xC7
      sts 0x7A, r16          ; ADCSRA: enable, start, /128 (first conversion: 25 × 128 cycles)
    halt: rjmp halt
    `);
    c.run(500);
    expect(c.canSnapshot()).toBe(false);
    expect(() => c.snapshotState()).toThrow(/opaque/i);
    c.run(5000);
    expect(c.canSnapshot()).toBe(true);
  });

  it('is false during an EEPROM write and true again afterwards', () => {
    const c = core(`
      ldi r16, 0x04
      out 0x1F, r16          ; EECR: EEMPE
      ldi r16, 0x06
      out 0x1F, r16          ; EECR: EEMPE | EEPE — erase+write, ≈ 3.6 ms + 1.8 ms
    halt: rjmp halt
    `);
    c.run(100);
    expect(c.canSnapshot()).toBe(false);
    c.run(60_000);
    expect(c.canSnapshot()).toBe(true);
  });

  it('is false while a USART byte is being received (opaque avr8js closure)', () => {
    const c = core(SERIAL_ECHO);
    c.run(200); // RXEN set
    c.uart(0).write(Uint8Array.of(0x41));
    c.run(c.cycle + 20); // reception of the byte has started: 160 cycles per frame at UBRR 0
    expect(c.canSnapshot()).toBe(false);
    c.run(c.cycle + 500);
    expect(c.canSnapshot()).toBe(true);
  });

  it('is false during a TWI transaction (wire-timing closures are opaque)', () => {
    const c = core(`
      ldi r16, 72
      sts 0xB8, r16          ; TWBR = 72 → 100 kHz
      ldi r16, 0xA4
      sts 0xBC, r16          ; TWINT | TWSTA | TWEN
    halt: rjmp halt
    `);
    // The START completes after 1 / 100 kHz = 160 cycles; the clock event is pending until then.
    c.run(50);
    expect(c.canSnapshot()).toBe(false);
    c.run(5000);
    expect(c.canSnapshot()).toBe(true);
  });

  it('is true with a restorable timer or USART transmit event pending', () => {
    const c = core(BLINK_PWM);
    c.run(1000);
    expect(c.canSnapshot()).toBe(true); // timer0 count event pending: restorable, not opaque
  });
});

describe('AvrUnoCore snapshot capture', () => {
  it('is a pure read: capturing never changes the run', () => {
    const reference = core(BLINK_PWM);
    const probed = core(BLINK_PWM);
    const edges = (c: AvrUnoCore) => {
      const out: number[] = [];
      c.onPinEdge((pin, level, cycle) => {
        if (pin === 'D6') out.push(level, cycle);
      });
      return out;
    };
    const refEdges = edges(reference);
    const probedEdges = edges(probed);
    const rand = prng(7);
    let at = 1000;
    while (at < 60_000) {
      reference.run(at);
      probed.run(at);
      const snap = probed.snapshotState();
      expect(probed.canSnapshot()).toBe(true);
      // A second capture of the unchanged machine is identical — capture mutated nothing.
      expect(probed.snapshotState()).toEqual(snap);
      at += 1000 + Math.floor(rand() * 3000);
    }
    reference.run(61_000);
    probed.run(61_000);
    expect(probedEdges).toEqual(refEdges);
    expectSameMachineState(probed, reference);
  });
});

describe('AvrUnoCore restore', () => {
  it('continues a PWM blink bit-identically through pending timer events', () => {
    const rand = prng(11);
    let sawTimerEvent = false;
    for (let trial = 0; trial < 5; trial++) {
      const probe = core(BLINK_PWM);
      const at = 2000 + Math.floor(rand() * 40_000);
      probe.run(at);
      const snap = probe.snapshotState() as {
        clock: readonly { ref: { kind: string } }[];
      };
      if (snap.clock.some((e) => e.ref.kind === 'timer')) sawTimerEvent = true;
      const clone = core(BLINK_PWM);
      clone.restoreState(snap);
      expectSameMachineState(clone, probe);
      // Run both well past the next timer events; state must stay identical.
      const end = at + 33_000 + Math.floor(rand() * 10_000);
      probe.run(end);
      clone.run(end);
      expectSameMachineState(clone, probe);
    }
    expect(sawTimerEvent).toBe(true);
  });

  it('restores serial transmission exactly across a frame boundary', () => {
    const rand = prng(23);
    let sawTxFrame = false;
    const txFramePending = (c: AvrUnoCore): boolean => {
      const m = (
        c as unknown as {
          machine: { tx: { endFrame: () => void }; cpu: { nextClockEvent: unknown } };
        }
      ).machine;
      for (let node = m.cpu.nextClockEvent as { callback: () => void; next: unknown } | null; node;) {
        if (node.callback === m.tx.endFrame) return true;
        node = node.next as typeof node;
      }
      return false;
    };
    for (let trial = 0; trial < 6; trial++) {
      const probe = core(SERIAL_TX);
      probe.run(200);
      // Step to a point where a transmit frame is in flight, then drift a few random cycles into it.
      for (let guard = 0; guard < 400 && !txFramePending(probe); guard++) probe.run(probe.cycle + 3);
      expect(txFramePending(probe)).toBe(true);
      probe.run(probe.cycle + Math.floor(rand() * 100));
      const at = probe.cycle;
      const snap = probe.snapshotState() as {
        clock: readonly { ref: { kind: string } }[];
      };
      if (snap.clock.some((e) => e.ref.kind === 'usart-tx')) sawTxFrame = true;
      const clone = core(SERIAL_TX);
      clone.restoreState(snap);
      const tail = (c: AvrUnoCore): [number, number][] => {
        const out: [number, number][] = [];
        c.uart(0).onData((bytes) => {
          for (const b of bytes) out.push([c.cycle, b]);
        });
        return out;
      };
      const probeTail = tail(probe);
      const cloneTail = tail(clone);
      probe.run(at + 3000);
      clone.run(at + 3000);
      expect(cloneTail).toEqual(probeTail);
      expect(cloneTail.length).toBeGreaterThan(0);
      expectSameMachineState(clone, probe);
    }
    expect(sawTxFrame).toBe(true);
  });

  it('receives queued rx bytes identically after a restore', () => {
    const probe = core(SERIAL_ECHO);
    probe.uart(0).write(Uint8Array.of(0x10, 0x20, 0x30));
    probe.run(0);
    const snap = probe.snapshotState(); // nothing consumed yet: the whole rx queue is pending input state
    const clone = core(SERIAL_ECHO);
    clone.restoreState(snap);
    const bytes = (c: AvrUnoCore): number[] => {
      const out: number[] = [];
      c.uart(0).onData((b) => out.push(...b));
      return out;
    };
    const probeBytes = bytes(probe);
    const cloneBytes = bytes(clone);
    probe.run(3000);
    clone.run(3000);
    expect(cloneBytes).toEqual(probeBytes);
    expect(probeBytes).toEqual([0x11, 0x21, 0x31]);
    expectSameMachineState(clone, probe);
  });

  it('applies scheduled inputs at the same cycle after a restore', () => {
    const source = `
      ldi r16, 0x20
      out 0x04, r16
      ldi r17, 0x04
      out 0x0b, r17
    loop:
      sbis 0x09, 2
      sbi 0x05, 5
      sbic 0x09, 2
      cbi 0x05, 5
      rjmp loop
    `;
    const probe = core(source);
    probe.scheduleInput('D2', { level: 1, volts: 5 }, 0);
    probe.scheduleInput('D2', { level: 0, volts: 0 }, 5000);
    probe.run(1000); // press is still pending in the input queue
    const snap = probe.snapshotState();
    const clone = core(source);
    clone.restoreState(snap);
    const edges = (c: AvrUnoCore): [number, number][] => {
      const out: [number, number][] = [];
      c.onPinEdge((pin, level, cycle) => {
        if (pin === 'D13') out.push([level, cycle]);
      });
      return out;
    };
    const probeEdges = edges(probe);
    const cloneEdges = edges(clone);
    probe.run(8000);
    clone.run(8000);
    expect(cloneEdges).toEqual(probeEdges);
    expect(probeEdges.length).toBeGreaterThan(0);
    expectSameMachineState(clone, probe);
  });

  it('keeps the EEPROM contents exactly across a restore', () => {
    const source = `
      ldi r16, 42
      out 0x20, r16          ; EEDR (io space 0x40 − 0x20)
      ldi r16, 7
      out 0x21, r16          ; EEARL
      ldi r16, 0x04
      out 0x1F, r16          ; EEMPE
      ldi r16, 0x06
      out 0x1F, r16          ; EEPE: erase+write byte 7 = 42
    halt: rjmp halt
    `;
    const probe = core(source);
    probe.run(100_000); // write completed, machine quiescent
    const snap = probe.snapshotState();
    const clone = core(source);
    clone.restoreState(snap);
    const memory = (c: AvrUnoCore): number[] =>
      Array.from((c as unknown as { eeprom: { memory: Uint8Array } }).eeprom.memory);
    expect(memory(clone)).toEqual(memory(probe));
    expect(memory(clone)[7]).toBe(42);
    probe.run(120_000);
    clone.run(120_000);
    expectSameMachineState(clone, probe);
  });

  it('restores the Servo/tone firmware bit-identically at random quiescent points', () => {
    const hex = CONFORMANCE_HEX.toneServo;
    const rand = prng(42);
    for (let trial = 0; trial < 3; trial++) {
      const probe = coreFromHex(hex);
      const at = runToQuiescent(probe, 100_000 + Math.floor(rand() * 200_000));
      const snap = probe.snapshotState();
      const clone = coreFromHex(hex);
      clone.restoreState(snap);
      expectSameMachineState(clone, probe);
      const end = at + 160_000;
      probe.run(end);
      clone.run(end);
      expectSameMachineState(clone, probe);
    }
  });

  it('restores the interrupt-driven firmware bit-identically', () => {
    const hex = CONFORMANCE_HEX.interrupts;
    const rand = prng(99);
    for (let trial = 0; trial < 3; trial++) {
      const probe = coreFromHex(hex);
      // Pulses on D2/D3/D4 exercise INT0/INT1/pin-change pending-interrupt state.
      for (let k = 0; k < 3; k++) {
        const t = 10_000 + k * 30_000;
        probe.scheduleInput('D2', { level: 1, volts: 5 }, t);
        probe.scheduleInput('D2', { level: 0, volts: 0 }, t + 8000);
        probe.scheduleInput('D4', { level: 1, volts: 5 }, t + 1600);
        probe.scheduleInput('D4', { level: 0, volts: 0 }, t + 9600);
      }
      const at = runToQuiescent(probe, 20_000 + Math.floor(rand() * 60_000));
      const snap = probe.snapshotState();
      const clone = coreFromHex(hex);
      clone.restoreState(snap);
      expectSameMachineState(clone, probe);
      const end = at + 60_000; // continue across the remaining pulses and their interrupts
      probe.run(end);
      clone.run(end);
      expectSameMachineState(clone, probe);
    }
  });

  it('restores mid-stream serial echo at random quiescent points', () => {
    const hex = CONFORMANCE_HEX.uart;
    const rand = prng(5);
    for (let trial = 0; trial < 3; trial++) {
      const probe = coreFromHex(hex);
      const at = runToQuiescent(probe, 50_000 + Math.floor(rand() * 200_000));
      const snap = probe.snapshotState();
      const clone = coreFromHex(hex);
      clone.restoreState(snap);
      expectSameMachineState(clone, probe);
      const end = at + 100_000;
      probe.run(end);
      clone.run(end);
      expectSameMachineState(clone, probe);
    }
  });

  it('restores SPI transfers bit-identically, including mid-transfer capture points', () => {
    // SPI completion is one of RoboSim's identifiable events, so even mid-transfer points are quiescent.
    const hex = CONFORMANCE_HEX.spi;
    const rand = prng(31);
    const transfers = (c: AvrUnoCore): number[] => {
      const out: number[] = [];
      c.attachSpi({ transfer: (byte) => (out.push(byte), byte ^ 0xff) });
      return out;
    };
    const spiPending = (c: AvrUnoCore): boolean =>
      (c.snapshotState() as { clock: readonly { ref: { kind: string } }[] }).clock.some(
        (e) => e.ref.kind === 'spi',
      );
    let sawSpiEvent = false;
    for (let trial = 0; trial < 3; trial++) {
      const probe = coreFromHex(hex);
      const probeTransfers = transfers(probe);
      // Step in small increments until a transfer is active, then drift a few random cycles into it.
      for (let guard = 0; guard < 3000 && !spiPending(probe); guard++) probe.run(probe.cycle + 3);
      expect(spiPending(probe)).toBe(true);
      probe.run(probe.cycle + Math.floor(rand() * 40));
      const at = probe.cycle;
      const snap = probe.snapshotState() as { clock: readonly { ref: { kind: string } }[] };
      if (snap.clock.some((e) => e.ref.kind === 'spi')) sawSpiEvent = true;
      const beforeRestore = probeTransfers.length;
      const clone = coreFromHex(hex);
      const cloneTransfers = transfers(clone);
      clone.restoreState(snap);
      expectSameMachineState(clone, probe);
      probe.run(at + 4000);
      clone.run(at + 4000);
      // The clone only sees transfers after the restore point; both must continue identically.
      expect(cloneTransfers).toEqual(probeTransfers.slice(beforeRestore));
      expectSameMachineState(clone, probe);
    }
    expect(sawSpiEvent).toBe(true);
  });

  it('restores a TWI transaction bit-identically from quiescent points between bytes', () => {
    const hex = CONFORMANCE_HEX.i2c;
    const rand = prng(77);
    for (let trial = 0; trial < 3; trial++) {
      const probe = coreFromHex(hex);
      const handler = {
        start: () => undefined,
        connect: () => true,
        write: () => true,
        read: () => 0x42,
        stop: () => undefined,
      };
      probe.attachI2c(handler);
      const at = runToQuiescent(probe, 5000 + Math.floor(rand() * 200_000));
      const snap = probe.snapshotState();
      const clone = coreFromHex(hex);
      // Handlers are wiring, not snapshot state (ADR-027): a fork re-attaches them, as here.
      clone.restoreState(snap);
      clone.attachI2c(handler);
      expectSameMachineState(clone, probe);
      const end = at + 200_000;
      probe.run(end);
      clone.run(end);
      expectSameMachineState(clone, probe);
    }
  });

  it('restores ADC-driven conversions bit-identically with analog input state', () => {
    const hex = CONFORMANCE_HEX.adc;
    const rand = prng(53);
    for (let trial = 0; trial < 3; trial++) {
      const probe = coreFromHex(hex);
      [0, 1, 2.5, 3.3].forEach((v, i) =>
        probe.scheduleInput(`A${i}`, { level: v >= 2.5 ? 1 : 0, volts: v }, 0),
      );
      // ADC conversions are opaque events, so capture points drift forward to quiescent boundaries.
      const at = runToQuiescent(probe, 100_000 + Math.floor(rand() * 300_000));
      const snap = probe.snapshotState();
      const clone = coreFromHex(hex);
      clone.restoreState(snap);
      expectSameMachineState(clone, probe);
      const end = at + 200_000;
      probe.run(end);
      clone.run(end);
      expectSameMachineState(clone, probe);
    }
  });

  it('round-trips random input schedules through restore (fuzz)', () => {
    const rand = prng(1337);
    for (let trial = 0; trial < 5; trial++) {
      const probe = core(BLINK_PWM);
      // A random sprinkling of input drives that stress the input queue and ADC channel values.
      const n = 2 + Math.floor(rand() * 4);
      for (let k = 0; k < n; k++) {
        const pin = ['D2', 'D7', 'A0', 'A3'][Math.floor(rand() * 4)] ?? 'D2';
        const volts = rand() * 5;
        probe.scheduleInput(pin, { level: volts >= 2.5 ? 1 : 0, volts }, 500 + Math.floor(rand() * 3000));
      }
      const at = runToQuiescent(probe, 200 + Math.floor(rand() * 1500));
      const snap = probe.snapshotState();
      const clone = core(BLINK_PWM);
      clone.restoreState(snap);
      expectSameMachineState(clone, probe);
      probe.run(at + 8000);
      clone.run(at + 8000);
      expectSameMachineState(clone, probe);
    }
  });

  it('restores a structured-cloned snapshot identically (worker transport)', () => {
    // Keyframes stay in the worker (TD §18.9), but a snapshot posted between workers must survive structured
    // clone: its typed arrays and tuple level maps have to come back intact.
    const probe = core(BLINK_PWM);
    probe.scheduleInput('A0', { level: 1, volts: 3 }, 4000);
    probe.run(9500);
    const snap = probe.snapshotState();
    const viaClone = core(BLINK_PWM);
    viaClone.restoreState(structuredClone(snap));
    expectSameMachineState(viaClone, probe);
    probe.run(20_000);
    viaClone.run(20_000);
    expectSameMachineState(viaClone, probe);
  });

  it('can restore one snapshot into several fresh cores (seek and fork reuse)', () => {
    const probe = core(BLINK_PWM);
    probe.run(7331);
    const snap = probe.snapshotState();
    const a = core(BLINK_PWM);
    const b = core(BLINK_PWM);
    a.restoreState(snap);
    b.restoreState(snap);
    a.run(20_000);
    b.run(20_000);
    expectSameMachineState(a, b);
  });

  it('rejects malformed or foreign state', () => {
    const c = core(BLINK_PWM);
    c.run(1000);
    const snap = c.snapshotState();
    expect(() => c.restoreState(null)).toThrow();
    expect(() => c.restoreState({})).toThrow();
    expect(() => c.restoreState({ ...(snap as object), version: 2 })).toThrow(/version/i);
    const foreign = core(BLINK_SOFTWARE);
    foreign.run(1000);
    expect(() => foreign.restoreState(snap)).toThrow(/program/i);
    // A valid restore does not throw and lands exactly.
    expect(() => c.restoreState(c.snapshotState())).not.toThrow();
  });
});

describe('avr8js shape drift guard (pinned 0.21.1)', () => {
  /*
   * The snapshot reaches into avr8js-private fields. If a future avr8js version adds, renames or drops a
   * field, this list stops matching and snapshot support must be re-validated before the upgrade lands.
   */
  const expected = {
    CPU: [
      'clockEventPool',
      'cycles',
      'data',
      'data16',
      'dataView',
      'gpioByPort',
      'gpioPorts',
      'maxInterrupt',
      'nextClockEvent',
      'nextInterrupt',
      'onWatchdogReset',
      'pc',
      'pc22Bits',
      'pendingInterrupts',
      'progBytes',
      'progMem',
      'readHooks',
      'sramBytes',
      'writeHooks',
    ],
    AVRTimer: [
      'MAX',
      'OCFA',
      'OCFB',
      'OCFC',
      'OVF',
      'compA',
      'compB',
      'config',
      'count',
      'countingUp',
      'cpu',
      'divider',
      'externalClockCallback',
      'externalClockRisingEdge',
      'hasOCRC',
      'highByteTemp',
      'icr',
      'lastCycle',
      'nextOcrA',
      'nextOcrB',
      'nextOcrC',
      'ocrA',
      'ocrB',
      'ocrC',
      'ocrUpdateMode',
      'tcnt',
      'tcntNext',
      'tcntUpdated',
      'timerMode',
      'topValue',
      'tovUpdateMode',
      'updateDivider',
    ],
    AVRIOPort: [
      'PCINT',
      'cpu',
      'externalClockListeners',
      'externalInts',
      'lastDdr',
      'lastPin',
      'lastValue',
      'listeners',
      'openCollector',
      'overrideMask',
      'overrideValue',
      'pinValue',
      'portConfig',
    ],
    AVRADC: [
      'ADC',
      'aref',
      'avcc',
      'channelValues',
      'config',
      'conversionCycles',
      'converting',
      'cpu',
      'onADCRead',
    ],
    AVRUSART: [
      'RXC',
      'TXC',
      'UDRE',
      'config',
      'cpu',
      'freqHz',
      'lineBuffer',
      'onByteTransmit',
      'onConfigurationChange',
      'onLineTransmit',
      'onRxComplete',
      'rxBusyValue',
      'rxByte',
    ],
    AVRSPI: ['SPI', 'config', 'cpu', 'freqHz', 'onByte', 'onTransfer', 'transmissionActive'],
    AVRTWI: ['TWI', 'busy', 'config', 'cpu', 'eventHandler', 'freqHz'],
    AVREEPROM: ['EER', 'backend', 'config', 'cpu', 'writeCompleteCycles', 'writeEnabledCycles'],
    EEPROMMemoryBackend: ['memory'],
  };

  it('freezes the peripheral field lists the snapshot depends on', () => {
    const c = core('halt: rjmp halt');
    const m = (
      c as unknown as {
        machine: {
          cpu: object;
          ports: Record<string, object>;
          timers: readonly object[];
          adc: object;
          usart: object;
          spi: object;
          twi: object;
          eepromPeripheral: object;
        };
      }
    ).machine;
    const keys = (o: object) => Object.keys(o).sort();
    expect(keys(m.cpu)).toEqual([...expected.CPU].sort());
    expect(keys(m.timers[0] ?? {})).toEqual([...expected.AVRTimer].sort());
    expect(keys(m.ports.B ?? {})).toEqual([...expected.AVRIOPort].sort());
    expect(keys(m.adc)).toEqual([...expected.AVRADC].sort());
    expect(keys(m.usart)).toEqual([...expected.AVRUSART].sort());
    expect(keys(m.spi)).toEqual([...expected.AVRSPI].sort());
    expect(keys(m.twi)).toEqual([...expected.AVRTWI].sort());
    expect(keys(m.eepromPeripheral)).toEqual([...expected.AVREEPROM].sort());
    expect(keys((c as unknown as { eeprom: object }).eeprom)).toEqual(
      [...expected.EEPROMMemoryBackend].sort(),
    );
  });

  it('keeps the machine layout the snapshot walks', () => {
    const c = core('halt: rjmp halt');
    const m = (c as unknown as { machine: Record<string, unknown> }).machine;
    expect(Object.keys(m).sort()).toEqual(
      [
        'adc',
        'cpu',
        'eepromPeripheral',
        'ports',
        'spi',
        'spiCompletion',
        'timers',
        'twi',
        'tx',
        'usart',
      ].sort(),
    );
    expect(m.timers).toHaveLength(3);
  });
});
