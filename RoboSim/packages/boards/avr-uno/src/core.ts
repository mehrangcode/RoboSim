import {
  AVRADC,
  AVREEPROM,
  AVRIOPort,
  AVRSPI,
  AVRTWI,
  AVRTimer,
  AVRUSART,
  CPU,
  EEPROMMemoryBackend,
  PinState,
  adcConfig,
  eepromConfig,
  portBConfig,
  portCConfig,
  portDConfig,
  spiConfig,
  timer0Config,
  timer1Config,
  timer2Config,
  twiConfig,
  usart0Config,
  type AVRTimerConfig,
  type TWIEventHandler,
} from 'avr8js';
import type {
  BusPins,
  FirmwareImage,
  I2cBusHandler,
  Level,
  McuCore,
  PinDrive,
  PinId,
  PinMode,
  PinOutput,
  SpiBusHandler,
  UartPort,
  Unsubscribe,
} from '@robosim/sim-core';
import { avrInstruction } from './decoder.generated.js';
import { parseIntelHex } from './ihex.js';
import { UNO_MCU_PINS, type McuPinMap, type PortName } from './pins.js';
import { TIMER0_KIND, TIMER1_KIND, TIMER2_KIND, pwmFromRegisters, type TimerKind } from './pwm.js';

export const ATMEGA328P_FLASH_BYTES = 0x8000;
export const ATMEGA328P_EEPROM_BYTES = 1024;
export const UNO_CLOCK_HZ = 16_000_000;

const TIMERS: readonly { readonly config: AVRTimerConfig; readonly kind: TimerKind }[] = [
  { config: timer0Config, kind: TIMER0_KIND },
  { config: timer1Config, kind: TIMER1_KIND },
  { config: timer2Config, kind: TIMER2_KIND },
];

interface PendingInput {
  readonly pin: McuPinMap;
  readonly drive: PinDrive;
  readonly atCycle: number;
}

/**
 * Double-buffered USART transmitter state (Technical Design §5.2). `endFrame` is one stable closure per
 * machine so a pending frame is an identifiable clock event (ADR-027); avr8js closures capture per build.
 */
interface TxState {
  shifting: boolean;
  buffered: number | null;
  readonly endFrame: () => void;
}

/**
 * The byte the current SPI transfer shifts back in. avr8js serializes transfers (write collision), so one
 * slot plus one stable completion closure per machine exactly matches a per-byte closure.
 */
interface SpiCompletion {
  miso: number;
  readonly callback: () => void;
}

interface Machine {
  readonly cpu: CPU;
  readonly ports: Readonly<Record<PortName, AVRIOPort>>;
  readonly adc: AVRADC;
  readonly usart: AVRUSART;
  readonly twi: AVRTWI;
  readonly spi: AVRSPI;
  readonly timers: readonly AVRTimer[];
  readonly eepromPeripheral: AVREEPROM;
  readonly tx: TxState;
  readonly spiCompletion: SpiCompletion;
}

/** Uno R3: TWI on A4/A5 (PC4/PC5), SPI on D11–D13 (PB3–PB5). */
export const UNO_BUS_PINS: BusPins = { sda: 'A4', scl: 'A5', mosi: 'D11', miso: 'D12', sck: 'D13' };

/** UCSR0A read-only status bits (ATmega328P datasheet §20.11.2). */
const UCSRA_RXC = 0x80;
const UCSRA_UDRE = 0x20;

/** I²C clock periods per byte on the wire: 8 data bits and the ACK. */
const I2C_BYTE_BITS = 9;

/* ------------------------------------------------------------------------------------------------------
 * IT-9 / ADR-027: exact snapshot and restore of the avr8js machine. Snapshots are plain data (no functions)
 * deep-copied at capture time. avr8js-private fields are reached through casts; the shape-drift test in
 * test/snapshot.test.ts freezes those field lists so an avr8js upgrade cannot drift silently.
 * --------------------------------------------------------------------------------------------------- */

/** Scalar fields of an avr8js interrupt config object; object identity is irrelevant to behavior. */
export interface AvrInterruptSnapshot {
  readonly address: number;
  readonly flagRegister: number;
  readonly flagMask: number;
  readonly enableRegister: number;
  readonly enableMask: number;
  readonly constant: boolean;
  readonly inverseFlag: boolean;
}

/** Identifiable clock events (ADR-027); everything else pending makes {@link AvrUnoCore.canSnapshot} false. */
export type AvrClockEventRef =
  | { readonly kind: 'timer'; readonly timer: number }
  | { readonly kind: 'usart-tx' }
  | { readonly kind: 'spi' };

export interface AvrClockEventSnapshot {
  /** Absolute CPU cycle the event is due (avr8js stores due cycles, not relative ones). */
  readonly due: number;
  readonly ref: AvrClockEventRef;
}

/** Mutable fields of one AVRTimer (interrupt config objects and `count` are constant per machine). */
export interface AvrTimerSnapshot {
  readonly lastCycle: number;
  readonly ocrA: number;
  readonly nextOcrA: number;
  readonly ocrB: number;
  readonly nextOcrB: number;
  readonly ocrC: number;
  readonly nextOcrC: number;
  readonly ocrUpdateMode: number;
  readonly tovUpdateMode: number;
  readonly icr: number;
  readonly timerMode: number;
  readonly topValue: number;
  readonly tcnt: number;
  readonly tcntNext: number;
  readonly compA: number;
  readonly compB: number;
  readonly compC: number;
  readonly tcntUpdated: boolean;
  readonly updateDivider: boolean;
  readonly countingUp: boolean;
  readonly divider: number;
  readonly externalClockRisingEdge: boolean;
  readonly highByteTemp: number;
  /** Whether the lazily resolved external-clock port reference is present. */
  readonly externalClock: boolean;
}

export interface AvrPortSnapshot {
  readonly pinValue: number;
  readonly overrideMask: number;
  readonly overrideValue: number;
  readonly lastValue: number;
  readonly lastDdr: number;
  readonly lastPin: number;
  readonly openCollector: number;
  /** Timer index whose external-clock listener sits on each pin (null: none). */
  readonly externalClockListeners: readonly (number | null)[];
  /** `constant` flag of the pin's external-interrupt config (low-level re-trigger), false when absent. */
  readonly externalInterruptConstant: readonly boolean[];
}

export interface AvrUnoSnapshot {
  readonly version: 1;
  /** FNV-1a over the flash words; restore into a core built for another program fails fast. */
  readonly programChecksum: number;
  readonly cpu: {
    readonly data: Uint8Array;
    readonly pc: number;
    readonly cycles: number;
    readonly nextInterrupt: number;
    readonly maxInterrupt: number;
    readonly pendingInterrupts: readonly (AvrInterruptSnapshot | null)[];
  };
  /**
   * Pending clock events in avr8js list order. Same-cycle order is significant (avr8js inserts before the
   * first node that is not strictly earlier), so the list is replayed verbatim, not re-sorted.
   */
  readonly clock: readonly AvrClockEventSnapshot[];
  readonly timers: readonly AvrTimerSnapshot[];
  readonly ports: Readonly<Record<PortName, AvrPortSnapshot>>;
  readonly adc: {
    readonly channelValues: readonly (number | null)[];
    readonly avcc: number;
    readonly aref: number;
    readonly converting: boolean;
    readonly conversionCycles: number;
  };
  readonly usart: {
    readonly rxBusy: boolean;
    readonly rxByte: number;
    readonly lineBuffer: string;
    readonly txShifting: boolean;
    readonly txBuffered: number | null;
  };
  readonly spi: { readonly transmissionActive: boolean; readonly pendingMiso: number };
  readonly twi: { readonly busy: boolean };
  readonly eeprom: {
    readonly writeEnabledCycles: number;
    readonly writeCompleteCycles: number;
    readonly memory: Uint8Array;
  };
  /** Scheduled inputs not yet applied, in application order. */
  readonly inputs: readonly {
    readonly pin: PinId;
    readonly level: Level;
    readonly volts: number;
    readonly atCycle: number;
  }[];
  /** Serial bytes written to the UART but not yet consumed by the receiver. */
  readonly rx: Uint8Array;
  readonly edgeLevels: readonly (readonly [PinId, Level])[];
  readonly inputLevels: readonly (readonly [PinId, Level])[];
  readonly modes: readonly (readonly [PinId, PinMode])[];
}

/** avr8js linked clock-event node; nodes are recreated directly so absolute due cycles are kept exactly. */
interface ClockEventNode {
  cycles: number;
  callback: () => void;
  next: ClockEventNode | null;
}

interface InterruptConfigShape {
  address: number;
  flagRegister: number;
  flagMask: number;
  enableRegister: number;
  enableMask: number;
  constant?: boolean;
  inverseFlag?: boolean;
}

/** Private CPU internals of pinned avr8js 0.21.1 (shape frozen by the drift test). */
interface CpuInternals {
  nextClockEvent: ClockEventNode | null;
  clockEventPool: ClockEventNode[];
  pendingInterrupts: (InterruptConfigShape | null)[];
}

/** Mutable view of an AVRTimer's private fields (pinned avr8js 0.21.1). */
interface TimerInternals {
  lastCycle: number;
  ocrA: number;
  nextOcrA: number;
  ocrB: number;
  nextOcrB: number;
  ocrC: number;
  nextOcrC: number;
  ocrUpdateMode: number;
  tovUpdateMode: number;
  icr: number;
  timerMode: number;
  topValue: number;
  tcnt: number;
  tcntNext: number;
  compA: number;
  compB: number;
  compC?: number;
  tcntUpdated: boolean;
  updateDivider: boolean;
  countingUp: boolean;
  divider: number;
  externalClockRisingEdge: boolean;
  highByteTemp: number;
  externalClockPort?: AVRIOPort;
  externalClockCallback: (value: boolean) => void;
}

interface PortInternals {
  pinValue: number;
  overrideMask: number;
  overrideValue: number;
  lastValue: number;
  lastDdr: number;
  lastPin: number;
  openCollector: number;
  externalClockListeners: (((value: boolean) => void) | null)[];
  externalInts: readonly ({ constant?: boolean } | null)[];
}

interface AdcInternals {
  channelValues: unknown[];
  avcc: number;
  aref: number;
  converting: boolean;
  conversionCycles: number;
}

interface UsartInternals {
  rxBusyValue: boolean;
  rxByte: number;
  lineBuffer: string;
}

interface SpiInternals {
  transmissionActive: boolean;
}

interface TwiInternals {
  busy: boolean;
}

interface EepromInternals {
  writeEnabledCycles: number;
  writeCompleteCycles: number;
}

function programChecksum(program: Uint16Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < program.length; i++) {
    h ^= program[i] ?? 0;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function modeOf(state: PinState): PinMode {
  if (state === PinState.Input) return 'input';
  if (state === PinState.InputPullUp) return 'input_pullup';
  return 'output';
}

/** ATmega328P firmware loaded into flash words (little-endian byte pairs). */
export function loadFirmware(fw: FirmwareImage): Uint16Array {
  if (fw.format !== 'ihex') throw new Error(`avr-uno accepts Intel HEX firmware, got '${fw.format}'`);
  let text = '';
  for (const b of fw.bytes) text += String.fromCharCode(b); // Intel HEX is plain ASCII
  const image = parseIntelHex(text, ATMEGA328P_FLASH_BYTES);
  const words = new Uint16Array(ATMEGA328P_FLASH_BYTES / 2);
  for (let i = 0; i < words.length; i++)
    words[i] = (image[2 * i] ?? 0xff) | ((image[2 * i + 1] ?? 0xff) << 8);
  return words;
}

/**
 * avr8js adapter implementing {@link McuCore} for the Uno (Technical Design §5.2): executes firmware
 * cycle by cycle, applies scheduled inputs at their exact cycle, derives PWM from timer registers,
 * and reports cycle-stamped edges on output pins.
 */
export class AvrUnoCore implements McuCore {
  readonly clockHz = UNO_CLOCK_HZ;
  readonly busPins = UNO_BUS_PINS;
  private i2cHandler: I2cBusHandler | null = null;
  private spiHandler: SpiBusHandler | null = null;
  private machine: Machine;
  private queue: PendingInput[] = [];
  private queueHead = 0;
  /** Bytes waiting for the receiver; consumed from `rxHead` (shift() is O(n) per byte on big pastes). */
  private rxQueue: number[] = [];
  private rxHead = 0;
  private readonly edgeListeners = new Set<(pin: PinId, level: Level, cycle: number) => void>();
  private readonly uartListeners = new Set<(bytes: Uint8Array) => void>();
  private readonly lastEdgeLevel = new Map<PinId, Level>();
  private readonly inputListeners = new Set<(pin: PinId, level: Level, cycle: number) => void>();
  private readonly lastInputLevel = new Map<PinId, Level>();
  private readonly modeListeners = new Set<
    (pin: PinId, mode: PinMode, cycle: number, level: Level) => void
  >();
  /** Last reported mode per pin; every pin resets as an input. */
  private readonly lastMode = new Map<PinId, PinMode>();
  private readonly pinById = new Map(UNO_MCU_PINS.map((p) => [p.id, p]));
  /** Erased (0xFF) like a new chip; it keeps its contents across `reset()`, as on the real part. */
  private readonly eeprom = new EEPROMMemoryBackend(ATMEGA328P_EEPROM_BYTES);

  constructor(private readonly program: Uint16Array) {
    this.machine = this.build();
  }

  static fromFirmware(fw: FirmwareImage): AvrUnoCore {
    return new AvrUnoCore(loadFirmware(fw));
  }

  get cycle(): number {
    return this.machine.cpu.cycles;
  }

  /** Byte address of the next instruction (avr8js counts words). */
  pc(): number {
    return this.machine.cpu.pc * 2;
  }

  /**
   * Whether the machine holds only state that {@link snapshotState} can capture (ADR-027). False while an
   * opaque avr8js clock event is pending: an ADC conversion, an EEPROM write, a USART receive, or TWI wire
   * timing. Timer count events, USART frames we started and SPI completions are identifiable and restorable,
   * so they do not block capture.
   */
  canSnapshot(): boolean {
    for (let node = this.cpuInternals().nextClockEvent; node; node = node.next) {
      if (this.classifyClockEvent(node.callback) === null) return false;
    }
    return true;
  }

  /**
   * Captures the full machine state as plain data (ADR-027): CPU data/memory, cycles and interrupt queue,
   * pending clock events with absolute due cycles, every peripheral's own fields, EEPROM contents, and
   * RoboSim's input/serial queues and level maps. A pure read: it never changes the run. Throws when an
   * opaque clock event is pending (check {@link canSnapshot} first).
   */
  snapshotState(): AvrUnoSnapshot {
    const { cpu, ports, adc, usart, spi, twi, eepromPeripheral, timers, tx, spiCompletion } = this.machine;
    const cpuRaw = this.cpuInternals();
    const clock: AvrClockEventSnapshot[] = [];
    for (let node = cpuRaw.nextClockEvent; node; node = node.next) {
      const ref = this.classifyClockEvent(node.callback);
      if (!ref) throw new Error('avr-uno: an opaque clock event is pending, so no exact snapshot exists');
      clock.push({ due: node.cycles, ref });
    }
    const pendingInterrupts = cpuRaw.pendingInterrupts.map((it) =>
      it
        ? {
            address: it.address,
            flagRegister: it.flagRegister,
            flagMask: it.flagMask,
            enableRegister: it.enableRegister,
            enableMask: it.enableMask,
            constant: it.constant === true,
            inverseFlag: it.inverseFlag === true,
          }
        : null,
    );
    const adcRaw = adc as unknown as AdcInternals;
    const usartRaw = usart as unknown as UsartInternals;
    const portSnapshots = {} as Record<PortName, AvrPortSnapshot>;
    for (const name of ['B', 'C', 'D'] as const) {
      const raw = ports[name] as unknown as PortInternals;
      portSnapshots[name] = {
        pinValue: raw.pinValue,
        overrideMask: raw.overrideMask,
        overrideValue: raw.overrideValue,
        lastValue: raw.lastValue,
        lastDdr: raw.lastDdr,
        lastPin: raw.lastPin,
        openCollector: raw.openCollector,
        // Normalized to 8 entries: avr8js keeps a sparse array, but holes, nulls and a short length all
        // behave identically (`?.` on read), so the canonical form is what snapshots compare by.
        externalClockListeners: Array.from({ length: 8 }, (_, pin) => {
          const listener = raw.externalClockListeners[pin];
          return listener ? this.timerIndexOf(listener) : null;
        }),
        externalInterruptConstant: raw.externalInts.map((it) => it?.constant === true),
      };
    }
    return {
      version: 1,
      programChecksum: programChecksum(this.program),
      cpu: {
        data: cpu.data.slice(),
        pc: cpu.pc,
        cycles: cpu.cycles,
        nextInterrupt: cpu.nextInterrupt,
        maxInterrupt: cpu.maxInterrupt,
        pendingInterrupts,
      },
      clock,
      timers: timers.map((timer) => {
        const t = timer as unknown as TimerInternals;
        return {
          lastCycle: t.lastCycle,
          ocrA: t.ocrA,
          nextOcrA: t.nextOcrA,
          ocrB: t.ocrB,
          nextOcrB: t.nextOcrB,
          ocrC: t.ocrC,
          nextOcrC: t.nextOcrC,
          ocrUpdateMode: t.ocrUpdateMode,
          tovUpdateMode: t.tovUpdateMode,
          icr: t.icr,
          timerMode: t.timerMode,
          topValue: t.topValue,
          tcnt: t.tcnt,
          tcntNext: t.tcntNext,
          compA: t.compA,
          compB: t.compB,
          compC: t.compC ?? 0,
          tcntUpdated: t.tcntUpdated,
          updateDivider: t.updateDivider,
          countingUp: t.countingUp,
          divider: t.divider,
          externalClockRisingEdge: t.externalClockRisingEdge,
          highByteTemp: t.highByteTemp,
          externalClock: t.externalClockPort !== undefined,
        };
      }),
      ports: portSnapshots,
      adc: {
        // JSON round-trips turn holes and `undefined` entries into null; both read back as 0 V in avr8js.
        channelValues: Array.from({ length: adcRaw.channelValues.length }, (_, i) => {
          const value = adcRaw.channelValues[i] as number | null | undefined;
          return value ?? null;
        }),
        avcc: adcRaw.avcc,
        aref: adcRaw.aref,
        converting: adcRaw.converting,
        conversionCycles: adcRaw.conversionCycles,
      },
      usart: {
        rxBusy: usartRaw.rxBusyValue,
        rxByte: usartRaw.rxByte,
        lineBuffer: usartRaw.lineBuffer,
        txShifting: tx.shifting,
        txBuffered: tx.buffered,
      },
      spi: {
        transmissionActive: (spi as unknown as SpiInternals).transmissionActive,
        pendingMiso: spiCompletion.miso,
      },
      twi: { busy: (twi as unknown as TwiInternals).busy },
      eeprom: {
        writeEnabledCycles: (eepromPeripheral as unknown as EepromInternals).writeEnabledCycles,
        writeCompleteCycles: (eepromPeripheral as unknown as EepromInternals).writeCompleteCycles,
        memory: (this.eeprom as unknown as { memory: Uint8Array }).memory.slice(),
      },
      inputs: this.queue.slice(this.queueHead).map((entry) => ({
        pin: entry.pin.id,
        level: entry.drive.level,
        volts: entry.drive.volts,
        atCycle: entry.atCycle,
      })),
      rx: Uint8Array.from(this.rxQueue.slice(this.rxHead)),
      edgeLevels: [...this.lastEdgeLevel],
      inputLevels: [...this.lastInputLevel],
      modes: [...this.lastMode],
    };
  }

  /**
   * Writes a snapshot from {@link snapshotState} into this machine in place (ADR-027) — intended for a core
   * freshly built from the same firmware, so closures and topology stay valid. Continuing afterwards is
   * bit-identical to the captured run. Clock events are recreated as linked nodes with their absolute due
   * cycles, preserving same-cycle order. Throws on a foreign shape or a different program.
   */
  restoreState(state: unknown): void {
    const snap = this.validateSnapshot(state);
    if (snap.programChecksum !== programChecksum(this.program)) {
      throw new Error('avr-uno: snapshot was taken from a different program');
    }
    const { cpu, ports, adc, usart, spi, twi, eepromPeripheral, timers, tx, spiCompletion } = this.machine;
    const cpuRaw = this.cpuInternals();
    cpu.data.set(snap.cpu.data);
    cpu.pc = snap.cpu.pc;
    cpu.cycles = snap.cpu.cycles;
    cpu.nextInterrupt = snap.cpu.nextInterrupt;
    cpu.maxInterrupt = snap.cpu.maxInterrupt;
    // avr8js reads these objects only by scalar fields, so fresh plain objects behave identically.
    cpuRaw.pendingInterrupts = snap.cpu.pendingInterrupts.map((it) => (it ? { ...it } : null));
    // Rebuild the event list directly: absolute due cycles and same-cycle order are exactly as captured.
    cpuRaw.clockEventPool = [];
    let head: ClockEventNode | null = null;
    let tail: ClockEventNode | null = null;
    for (const event of snap.clock) {
      const node: ClockEventNode = {
        cycles: event.due,
        callback: this.resolveClockEvent(event.ref),
        next: null,
      };
      if (tail) tail.next = node;
      else head = node;
      tail = node;
    }
    cpuRaw.nextClockEvent = head;

    timers.forEach((timer, index) => {
      const snapTimer = snap.timers[index];
      if (!snapTimer) throw new Error(`avr-uno: snapshot is missing timer ${index}`);
      const t = timer as unknown as TimerInternals;
      t.lastCycle = snapTimer.lastCycle;
      t.ocrA = snapTimer.ocrA;
      t.nextOcrA = snapTimer.nextOcrA;
      t.ocrB = snapTimer.ocrB;
      t.nextOcrB = snapTimer.nextOcrB;
      t.ocrC = snapTimer.ocrC;
      t.nextOcrC = snapTimer.nextOcrC;
      t.ocrUpdateMode = snapTimer.ocrUpdateMode;
      t.tovUpdateMode = snapTimer.tovUpdateMode;
      t.icr = snapTimer.icr;
      t.timerMode = snapTimer.timerMode;
      t.topValue = snapTimer.topValue;
      t.tcnt = snapTimer.tcnt;
      t.tcntNext = snapTimer.tcntNext;
      t.compA = snapTimer.compA;
      t.compB = snapTimer.compB;
      // Only the 8-bit timers without a C channel lack `compC`; keep that absence (the drift guard lists keys).
      if (t.compC !== undefined) t.compC = snapTimer.compC;
      t.tcntUpdated = snapTimer.tcntUpdated;
      t.updateDivider = snapTimer.updateDivider;
      t.countingUp = snapTimer.countingUp;
      t.divider = snapTimer.divider;
      t.externalClockRisingEdge = snapTimer.externalClockRisingEdge;
      t.highByteTemp = snapTimer.highByteTemp;
      if (snapTimer.externalClock) {
        const port = this.portsByConfigPin(TIMERS[index]?.config.externalClockPort ?? 0);
        if (port) t.externalClockPort = port;
      } else {
        delete t.externalClockPort;
      }
    });

    for (const name of ['B', 'C', 'D'] as const) {
      const raw = ports[name] as unknown as PortInternals;
      const snapPort = snap.ports[name];
      raw.pinValue = snapPort.pinValue;
      raw.overrideMask = snapPort.overrideMask;
      raw.overrideValue = snapPort.overrideValue;
      raw.lastValue = snapPort.lastValue;
      raw.lastDdr = snapPort.lastDdr;
      raw.lastPin = snapPort.lastPin;
      raw.openCollector = snapPort.openCollector;
      raw.externalClockListeners.length = 0;
      snapPort.externalClockListeners.forEach((index) => {
        const timer = index === null ? undefined : timers[index];
        raw.externalClockListeners.push(
          timer ? (timer as unknown as TimerInternals).externalClockCallback : null,
        );
      });
      snapPort.externalInterruptConstant.forEach((constant, pin) => {
        const external = raw.externalInts[pin];
        if (external) external.constant = constant;
      });
    }

    const adcRaw = adc as unknown as AdcInternals;
    snap.adc.channelValues.forEach((value, i) => {
      adcRaw.channelValues[i] = value;
    });
    adcRaw.channelValues.length = snap.adc.channelValues.length;
    adcRaw.avcc = snap.adc.avcc;
    adcRaw.aref = snap.adc.aref;
    adcRaw.converting = snap.adc.converting;
    adcRaw.conversionCycles = snap.adc.conversionCycles;

    const usartRaw = usart as unknown as UsartInternals;
    usartRaw.rxBusyValue = snap.usart.rxBusy;
    usartRaw.rxByte = snap.usart.rxByte;
    usartRaw.lineBuffer = snap.usart.lineBuffer;
    tx.shifting = snap.usart.txShifting;
    tx.buffered = snap.usart.txBuffered;

    (spi as unknown as SpiInternals).transmissionActive = snap.spi.transmissionActive;
    spiCompletion.miso = snap.spi.pendingMiso;
    (twi as unknown as TwiInternals).busy = snap.twi.busy;
    const eepromRaw = eepromPeripheral as unknown as EepromInternals;
    eepromRaw.writeEnabledCycles = snap.eeprom.writeEnabledCycles;
    eepromRaw.writeCompleteCycles = snap.eeprom.writeCompleteCycles;
    (this.eeprom as unknown as { memory: Uint8Array }).memory.set(snap.eeprom.memory);

    this.queue = snap.inputs.map((entry) => {
      const pin = this.pinById.get(entry.pin);
      if (!pin) throw new Error(`avr-uno: snapshot names unknown pin '${entry.pin}'`);
      return { pin, drive: { level: entry.level, volts: entry.volts }, atCycle: entry.atCycle };
    });
    this.queueHead = 0;
    this.rxQueue = Array.from(snap.rx);
    this.rxHead = 0;
    this.lastEdgeLevel.clear();
    for (const [pin, level] of snap.edgeLevels) this.lastEdgeLevel.set(pin, level);
    this.lastInputLevel.clear();
    for (const [pin, level] of snap.inputLevels) this.lastInputLevel.set(pin, level);
    this.lastMode.clear();
    for (const [pin, mode] of snap.modes) this.lastMode.set(pin, mode);
  }

  run(untilCycle: number): void {
    const { cpu, usart } = this.machine;
    while (cpu.cycles < untilCycle) {
      // Inputs may be scheduled from inside an instruction (edge listeners), so check the head each time.
      const next = this.queue[this.queueHead];
      if (next && next.atCycle <= cpu.cycles) this.applyDueInputs(cpu.cycles);
      if (this.rxHead < this.rxQueue.length && usart.rxEnable && !usart.rxBusy) this.receiveNext(usart);
      avrInstruction(cpu);
      cpu.tick();
    }
  }

  scheduleInput(pin: PinId, drive: PinDrive, atCycle: number): void {
    const map = this.pinById.get(pin);
    if (!map) throw new Error(`Unknown Uno pin '${pin}'`);
    const entry: PendingInput = { pin: map, drive, atCycle };
    // Keep the pending tail sorted by cycle; equal cycles stay in arrival order.
    let i = this.queue.length;
    while (i > this.queueHead && (this.queue[i - 1]?.atCycle ?? 0) > atCycle) i--;
    this.queue.splice(i, 0, entry);
  }

  pinOutputs(): ReadonlyMap<PinId, PinOutput> {
    const { ports } = this.machine;
    const out = new Map<PinId, PinOutput>();
    for (const p of UNO_MCU_PINS) {
      const state = ports[p.port].pinState(p.bit);
      const mode = modeOf(state);
      const level: Level = state === PinState.High ? 1 : 0;
      const timer = p.oc ? TIMERS[p.oc.timer] : undefined;
      const pwm =
        mode === 'output' && p.oc && timer
          ? pwmFromRegisters(this.timerRegisters(timer.config), timer.kind, p.oc.channel, this.clockHz)
          : null;
      out.set(p.id, pwm ? { mode, level, pwm } : { mode, level });
    }
    return out;
  }

  onPinEdge(cb: (pin: PinId, level: Level, cycle: number) => void): Unsubscribe {
    this.edgeListeners.add(cb);
    return () => this.edgeListeners.delete(cb);
  }

  onPinInput(cb: (pin: PinId, level: Level, cycle: number) => void): Unsubscribe {
    this.inputListeners.add(cb);
    return () => this.inputListeners.delete(cb);
  }

  onPinModeChange(cb: (pin: PinId, mode: PinMode, cycle: number, level: Level) => void): Unsubscribe {
    this.modeListeners.add(cb);
    return () => this.modeListeners.delete(cb);
  }

  uart(index: number): UartPort {
    if (index !== 0) throw new Error(`ATmega328P has one USART, got index ${index}`);
    return {
      write: (bytes) => {
        for (const b of bytes) this.rxQueue.push(b); // no spread: a pasted file can be megabytes
      },
      baud: () => {
        const usart = this.machine.usart;
        return usart.txEnable ? usart.baudRate : 0;
      },
      onData: (cb) => {
        this.uartListeners.add(cb);
        return () => this.uartListeners.delete(cb);
      },
    };
  }

  attachI2c(handler: I2cBusHandler): Unsubscribe {
    this.i2cHandler = handler;
    return () => {
      if (this.i2cHandler === handler) this.i2cHandler = null;
    };
  }

  attachSpi(handler: SpiBusHandler): Unsubscribe {
    this.spiHandler = handler;
    return () => {
      if (this.spiHandler === handler) this.spiHandler = null;
    };
  }

  reset(): void {
    this.queue = [];
    this.queueHead = 0;
    this.rxQueue = [];
    this.rxHead = 0;
    this.lastEdgeLevel.clear();
    this.lastInputLevel.clear();
    this.lastMode.clear();
    this.machine = this.build();
  }

  private build(): Machine {
    const cpu = new CPU(this.program.slice());
    // Timer and EEPROM instances are kept: their private fields are part of the snapshot (ADR-027).
    const timers = TIMERS.map(({ config }) => new AVRTimer(cpu, config));
    const ports: Record<PortName, AVRIOPort> = {
      B: new AVRIOPort(cpu, portBConfig),
      C: new AVRIOPort(cpu, portCConfig),
      D: new AVRIOPort(cpu, portDConfig),
    };
    const adc = new AVRADC(cpu, adcConfig);
    const eepromPeripheral = new AVREEPROM(cpu, this.eeprom, eepromConfig);
    const twi = new AVRTWI(cpu, twiConfig, UNO_CLOCK_HZ);
    twi.eventHandler = this.twiEvents(cpu, twi);
    const spi = new AVRSPI(cpu, spiConfig, UNO_CLOCK_HZ);
    const spiCompletion: SpiCompletion = {
      miso: 0xff,
      callback: () => spi.completeTransfer(spiCompletion.miso),
    };
    spi.onByte = (value) => {
      const time = cpu.cycles / UNO_CLOCK_HZ;
      spiCompletion.miso = this.spiHandler?.transfer(value, time) ?? 0xff;
      cpu.addClockEvent(spiCompletion.callback, spi.transferCycles);
    };
    const usart = new AVRUSART(cpu, usart0Config, UNO_CLOCK_HZ);
    const tx = this.bufferTransmitter(cpu, usart);
    for (const name of ['B', 'C', 'D'] as const) {
      const pins = UNO_MCU_PINS.filter((p) => p.port === name);
      ports[name].addListener(() => {
        this.emitModes(ports[name], pins, cpu);
        this.emitEdges(ports[name], pins, cpu);
      });
    }
    return { cpu, ports, adc, usart, twi, spi, timers, eepromPeripheral, tx, spiCompletion };
  }

  /**
   * TWI master events → the attached I²C handler, each completed after its time on the wire at the
   * SCL frequency from TWBR/TWSR (so `Wire.setClock` matters). Without a handler nothing answers.
   */
  private twiEvents(cpu: CPU, twi: AVRTWI): TWIEventHandler {
    const later = (bits: number, done: () => void): void => {
      const cycles = Math.max(1, Math.round((bits * UNO_CLOCK_HZ) / twi.sclFrequency));
      cpu.addClockEvent(done, cycles);
    };
    const now = (): number => cpu.cycles / UNO_CLOCK_HZ;
    return {
      start: (repeated) => {
        this.i2cHandler?.start(repeated, now());
        later(1, () => twi.completeStart());
      },
      stop: () => {
        this.i2cHandler?.stop(now());
        later(1, () => twi.completeStop());
      },
      connectToSlave: (address, write) => {
        const ack = this.i2cHandler?.connect(address, !write, now()) ?? false;
        later(I2C_BYTE_BITS, () => twi.completeConnect(ack));
      },
      writeByte: (value) => {
        const ack = this.i2cHandler?.write(value, now()) ?? false;
        later(I2C_BYTE_BITS, () => twi.completeWrite(ack));
      },
      readByte: (ack) => {
        const value = this.i2cHandler?.read(ack, now()) ?? 0xff;
        later(I2C_BYTE_BITS, () => twi.completeRead(value));
      },
    };
  }

  /**
   * The ATmega328P transmitter is double-buffered: UDR hands its byte to the shift register at once when
   * that is idle, so the next byte can wait in UDR and frames go out back to back. avr8js signals UDRE
   * only after a whole frame, which adds the UDRE interrupt latency to every byte (≈ 5 % slower output at
   * 115200 baud). This replaces its UDR write hook; a byte is reported when it starts on the wire.
   */
  private bufferTransmitter(cpu: CPU, usart: AVRUSART): TxState {
    type Interrupt = Parameters<CPU['setInterruptFlag']>[0];
    const internals = usart as unknown as { UDRE: Interrupt; TXC: Interrupt; cyclesPerChar: number };
    const { UDRE, TXC } = internals;
    // `shifting`/`buffered` live on the returned object: they are snapshot state, and the stable `endFrame`
    // closure is the identifiable clock event of a frame in flight (ADR-027).
    const tx: TxState = {
      shifting: false,
      buffered: null,
      endFrame: () => {
        if (tx.buffered === null) {
          tx.shifting = false;
          cpu.setInterruptFlag(TXC);
          return;
        }
        const byte = tx.buffered;
        tx.buffered = null;
        startFrame(byte);
        cpu.setInterruptFlag(UDRE);
      },
    };
    const startFrame = (byte: number): void => {
      tx.shifting = true;
      const data = Uint8Array.of(byte);
      for (const cb of this.uartListeners) cb(data);
      cpu.addClockEvent(tx.endFrame, internals.cyclesPerChar);
    };
    // RXC and UDRE are read-only status bits; avr8js's UCSRA hook clears them on every write (Serial.write
    // writes UCSRA to clear TXC), which would stall the buffer and could drop a received byte's flag.
    const statusHook = cpu.writeHooks[usart0Config.UCSRA];
    cpu.writeHooks[usart0Config.UCSRA] = (value, oldValue, addr, mask) => {
      const handled = statusHook?.(value, oldValue, addr, mask);
      cpu.data[usart0Config.UCSRA] =
        (cpu.data[usart0Config.UCSRA] ?? 0) | (oldValue & (UCSRA_RXC | UCSRA_UDRE));
      return handled;
    };
    cpu.writeHooks[usart0Config.UDR] = (value) => {
      cpu.clearInterrupt(TXC);
      if (tx.shifting) {
        tx.buffered = value;
        cpu.clearInterrupt(UDRE);
      } else {
        startFrame(value);
        cpu.setInterruptFlag(UDRE);
      }
      return true;
    };
    return tx;
  }

  private emitModes(port: AVRIOPort, pins: readonly McuPinMap[], cpu: CPU): void {
    if (this.modeListeners.size === 0) return;
    for (const p of pins) {
      const state = port.pinState(p.bit);
      const mode = modeOf(state);
      if ((this.lastMode.get(p.id) ?? 'input') === mode) continue;
      this.lastMode.set(p.id, mode);
      const level: Level = state === PinState.High ? 1 : 0;
      for (const cb of this.modeListeners) cb(p.id, mode, cpu.cycles, level);
    }
  }

  private emitEdges(port: AVRIOPort, pins: readonly McuPinMap[], cpu: CPU): void {
    if (this.edgeListeners.size === 0) return;
    for (const p of pins) {
      const state = port.pinState(p.bit);
      if (state !== PinState.High && state !== PinState.Low) continue;
      const level: Level = state === PinState.High ? 1 : 0;
      if (this.lastEdgeLevel.get(p.id) === level) continue;
      const first = !this.lastEdgeLevel.has(p.id);
      this.lastEdgeLevel.set(p.id, level);
      if (first && level === 0) continue; // pin just became an output at its reset level: not an edge
      for (const cb of this.edgeListeners) cb(p.id, level, cpu.cycles);
    }
  }

  private cpuInternals(): CpuInternals {
    return this.machine.cpu as unknown as CpuInternals;
  }

  /** The portable kind of a pending clock event, or null when the closure is avr8js-internal (opaque). */
  private classifyClockEvent(callback: () => void): AvrClockEventRef | null {
    const { tx, spiCompletion } = this.machine;
    if (callback === tx.endFrame) return { kind: 'usart-tx' };
    if (callback === spiCompletion.callback) return { kind: 'spi' };
    const index = this.machine.timers.findIndex((timer) => timer.count === callback);
    return index >= 0 ? { kind: 'timer', timer: index } : null;
  }

  /** The per-machine closure that {@link classifyClockEvent} names; only usart-tx and spi are single instances. */
  private resolveClockEvent(ref: AvrClockEventRef): () => void {
    switch (ref.kind) {
      case 'usart-tx':
        return this.machine.tx.endFrame;
      case 'spi':
        return this.machine.spiCompletion.callback;
      case 'timer': {
        const timer = this.machine.timers[ref.timer];
        if (!timer) throw new Error(`avr-uno: snapshot names unknown timer ${ref.timer}`);
        return timer.count;
      }
    }
  }

  /** Index in `TIMERS` of the timer whose external-clock callback is `listener`, or null. */
  private timerIndexOf(listener: (value: boolean) => void): number | null {
    const index = this.machine.timers.findIndex(
      (timer) => (timer as unknown as TimerInternals).externalClockCallback === listener,
    );
    return index >= 0 ? index : null;
  }

  private portsByConfigPin(portRegister: number): AVRIOPort | undefined {
    return Object.values(this.machine.ports).find((port) => port.portConfig.PORT === portRegister);
  }

  /** Checks a snapshot, failing fast on anything that is not one this core produced. */
  private validateSnapshot(state: unknown): AvrUnoSnapshot {
    if (typeof state !== 'object' || state === null) {
      throw new Error('avr-uno: not a valid snapshot (not an object)');
    }
    const snap = state as Partial<AvrUnoSnapshot>;
    if (snap.version !== 1) throw new Error(`avr-uno: unsupported snapshot version ${String(snap.version)}`);
    const valid =
      snap.cpu instanceof Object &&
      snap.cpu.data instanceof Uint8Array &&
      Array.isArray(snap.clock) &&
      Array.isArray(snap.timers) &&
      snap.ports instanceof Object &&
      snap.adc instanceof Object &&
      snap.usart instanceof Object &&
      snap.spi instanceof Object &&
      snap.twi instanceof Object &&
      snap.eeprom?.memory instanceof Uint8Array &&
      Array.isArray(snap.inputs) &&
      snap.rx instanceof Uint8Array &&
      Array.isArray(snap.edgeLevels) &&
      Array.isArray(snap.inputLevels) &&
      Array.isArray(snap.modes);
    if (!valid) throw new Error('avr-uno: not a valid snapshot');
    return state as AvrUnoSnapshot;
  }

  private receiveNext(usart: AVRUSART): void {
    usart.writeByte(this.rxQueue[this.rxHead++] ?? 0);
    if (this.rxHead > 4096) {
      this.rxQueue = this.rxQueue.slice(this.rxHead);
      this.rxHead = 0;
    }
  }

  private applyDueInputs(cycle: number): void {
    while (this.queueHead < this.queue.length) {
      const next = this.queue[this.queueHead];
      if (!next || next.atCycle > cycle) break;
      this.queueHead++;
      const { pin, drive } = next;
      this.machine.ports[pin.port].setPin(pin.bit, drive.level === 1);
      if (pin.adc !== undefined) this.machine.adc.channelValues[pin.adc] = drive.volts;
      if (this.lastInputLevel.get(pin.id) !== drive.level) {
        this.lastInputLevel.set(pin.id, drive.level);
        for (const cb of this.inputListeners) cb(pin.id, drive.level, next.atCycle);
      }
    }
    if (this.queueHead > 1024) {
      this.queue = this.queue.slice(this.queueHead);
      this.queueHead = 0;
    }
  }

  private timerRegisters(config: AVRTimerConfig): {
    tccra: number;
    tccrb: number;
    ocrA: number;
    ocrB: number;
    icr: number;
  } {
    const d = this.machine.cpu.data;
    const word = (addr: number): number => (d[addr] ?? 0) | ((d[addr + 1] ?? 0) << 8);
    const sixteen = config === timer1Config;
    return {
      tccra: d[config.TCCRA] ?? 0,
      tccrb: d[config.TCCRB] ?? 0,
      ocrA: sixteen ? word(config.OCRA) : (d[config.OCRA] ?? 0),
      ocrB: sixteen ? word(config.OCRB) : (d[config.OCRB] ?? 0),
      icr: sixteen ? word(config.ICR) : 0,
    };
  }
}
