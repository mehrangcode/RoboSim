/**
 * Worker protocol (Technical Design §5.8). Hot state (time, parts, pins, robot, challenge) travels as
 * binary snapshots — a shared double buffer, or transferable buffers without cross-origin isolation;
 * discrete happenings (serial output, findings, faults, damage) travel as events.
 */
import type { ProjectDocument } from '@robosim/shared';
import type { DictDelta } from './snapshot-codec.js';

export type BenchScenarioId =
  | 'blink'
  | 'button'
  | 'dimmer'
  | 'servo'
  | 'serial'
  | 'rgb-melody'
  | 'relay-counter'
  | 'half-adder'
  | 'led-bar'
  | 'stepper-knob'
  | 'motor-driver'
  | 'keypad-lock'
  | 'input-devices'
  | 'timer-555'
  | 'rc-charge'
  | 'transistor-motor'
  | 'mosfet-ramp'
  | 'oled-knob'
  | 'lcd-hello'
  | 'imu-tilt'
  | 'weather-station'
  | 'thermometers'
  | 'neopixel-rainbow';
export type SafetyScenarioId =
  'led-no-resistor' | 'outputs-fighting' | 'motor-on-pin' | 'floating-input' | 'no-flyback';
export type ScenarioId =
  | 'line-follower'
  | 'bump-avoider'
  | 'laser-avoider'
  | 'maze-solver'
  | 'sumo-bot'
  | BenchScenarioId
  | SafetyScenarioId;

export const BENCH_SCENARIOS: readonly BenchScenarioId[] = [
  'blink',
  'button',
  'dimmer',
  'servo',
  'serial',
  'rgb-melody',
  'relay-counter',
  'half-adder',
  'led-bar',
  'stepper-knob',
  'motor-driver',
  'keypad-lock',
  'input-devices',
  'timer-555',
  'rc-charge',
  'transistor-motor',
  'mosfet-ramp',
  'oled-knob',
  'lcd-hello',
  'imu-tilt',
  'weather-station',
  'thermometers',
  'neopixel-rainbow',
];
export const SAFETY_SCENARIOS: readonly SafetyScenarioId[] = [
  'led-no-resistor',
  'outputs-fighting',
  'motor-on-pin',
  'floating-input',
  'no-flyback',
];
/** Longest verified run in simulated seconds (Technical Design §11.1). */
export const MAX_SIM_SECONDS = 300;

export const SCENARIOS: readonly ScenarioId[] = [
  'line-follower',
  'bump-avoider',
  'laser-avoider',
  'maze-solver',
  'sumo-bot',
  ...BENCH_SCENARIOS,
  ...SAFETY_SCENARIOS,
];

/** A safety finding as shown in the Lab (FR-SAF-06); texts come from i18n `<messageKey>.title|why|fix`. */
export interface FindingView {
  readonly ruleId: string;
  readonly severity: 'error' | 'warning';
  readonly kind: 'static' | 'runtime';
  readonly componentIds: readonly string[];
  readonly pinIds: readonly string[];
  readonly messageKey: string;
  readonly params: Readonly<Record<string, string | number>>;
  /** Sketch lines (file, 1-based line and column) of a code-aware finding. */
  readonly codeRefs?: readonly { readonly file: string; readonly line: number; readonly column: number }[];
}

/** A user interaction, stamped with the slice it was applied at (the simulation was at that slice). */
export type InputLogEntry =
  | {
      readonly slice: number;
      readonly kind: 'component';
      readonly componentId: string;
      readonly name: string;
      readonly value: number | boolean;
    }
  | { readonly slice: number; readonly kind: 'serial'; readonly text: string };

/** A compiled program for the board; the build service produces it (Intel HEX for the Uno). */
export interface FirmwarePayload {
  readonly format: 'ihex';
  readonly text: string;
  readonly sha256: string;
}

export interface SourceFile {
  readonly name: string;
  readonly content: string;
}

/**
 * What to simulate: a built-in Lab demo, a project document with its firmware, or a built-in demo's
 * circuit running the user's own code (the Lab's sketch tab: files + the firmware built from them).
 */
export type RunSource =
  | { readonly scenario: ScenarioId }
  | { readonly project: ProjectDocument; readonly firmware: FirmwarePayload }
  | {
      readonly template: ScenarioId;
      readonly files: readonly SourceFile[];
      readonly firmware: FirmwarePayload;
    };

/**
 * Everything needed to reproduce a run bit for bit (Technical Design §5.9): the project and
 * firmware themselves, so an exported log replays anywhere with the same engine version.
 */
export interface InputLog {
  readonly engineVersion: string;
  /** Set when the run was a built-in demo. */
  readonly scenario: ScenarioId | null;
  readonly project: ProjectDocument;
  readonly firmware: FirmwarePayload;
  readonly seed: number;
  readonly entries: readonly InputLogEntry[];
  /** Slice the run had reached when the log was exported (a verified run can stop there). */
  readonly endSlice?: number;
  /**
   * Set on an explicit IT-9 fork (the run was resumed from a past slice). Informational: a replay
   * ignores it and replays from slice 0, because the restore was exact.
   */
  readonly forkOf?: { readonly slice: number; readonly parentEndSlice: number };
}

export type MainToWorker =
  | (RunSource & {
      readonly type: 'load';
      readonly seed?: number;
      /** Replays these inputs at their recorded slices. */
      readonly inputLog?: readonly InputLogEntry[];
      /**
       * Runs unpaced to this slice first, posting `progress`, then waits paused (FR-SIM-16 *Replay the
       * last 5 s*, until IT-9's seek). Cancelled by `control: pause` or `reset`.
       */
      readonly fastForwardTo?: number;
    })
  | { readonly type: 'control'; readonly action: 'run' | 'pause' | 'reset' | 'step' }
  | { readonly type: 'speed'; readonly value: number }
  | {
      readonly type: 'input';
      readonly componentId: string;
      readonly name: string;
      readonly value: number | boolean;
    }
  /** Bytes for the MCU's UART RX (Serial Monitor), UTF-8 encoded. */
  | { readonly type: 'serial'; readonly text: string }
  /** Asks for the input log of the current run (answered with `inputLog`). */
  | { readonly type: 'exportLog' }
  /**
   * Time travel (IT-9, TD §18.9): views the exact state at `slice` of the current run. The live run
   * is parked untouched (a running one pauses first) and a separate restored scenario steps to the
   * slice cooperatively, posting `progress` with `task: 'seek'`; answered with `seeked` and an exact
   * frame. A newer seek, `seekLive`, `fork`, `load` or any `control` supersedes and cancels it.
   */
  | { readonly type: 'seek'; readonly slice: number }
  /** Back to the end of the original (parked) run; instant, never forks. */
  | { readonly type: 'seekLive' }
  /**
   * Resume from here: the viewed state becomes the live run, truncating the input log, keyframes and
   * view buffers after the viewed slice. Instruments re-subscribe as on `load`; the forked run
   * resumes pacing immediately (US-SIM-13 AC3). Ignored while no exact view is active.
   */
  | { readonly type: 'fork' }
  /**
   * Logic analyzer (FR-SIM-08): records these MCU pins from now on, also after a reset, until
   * `pins: null`. Answered with `edges` messages; view only, so it is not part of the input log.
   */
  | { readonly type: 'probe'; readonly pins: readonly string[] | null }
  /**
   * Measurement channel (FR-SIM-13, ADR-026): subscribes `channel` to these probes from now on, also
   * after a reset, until `probes: null`. Answered with `measures`; view only, never in the input log.
   */
  | {
      readonly type: 'measure';
      readonly channel: MeasureChannel;
      readonly probes: readonly MeasureProbe[] | null;
    }
  /**
   * Oscilloscope fine mode (TD §18.3): while on, `v` scope channels also record their value at every
   * integration sub-step of a reactive circuit, answered with `scopeFine`. Kept across resets like the
   * subscription; it does not start a new one, so the scope history stays. View only.
   */
  | { readonly type: 'scopeFine'; readonly on: boolean }
  /** Power budget recording (TD §18.4): on while the panel is open or "record every run" is set. */
  | { readonly type: 'energy'; readonly on: boolean }
  /**
   * Resistance between two points on a fresh static instance: of the loaded run while it is not
   * running, or of `project` when given (the circuit being edited; no run needed).
   */
  | {
      readonly type: 'ohms';
      readonly id: number;
      readonly red: PointRef;
      readonly black: PointRef | null;
      readonly project?: ProjectDocument;
    };

/** A point on the circuit addressed by document ids; part `board` is the Uno header (BOARD_PART). */
export interface PointRef {
  readonly part: string;
  readonly pin: string;
}

/** What one probe reads: volts red − black (null = GND), scale·Σ current into the pins (A), or power (W). */
export type MeasureProbe =
  | { readonly kind: 'v'; readonly red: PointRef; readonly black: PointRef | null }
  | { readonly kind: 'i'; readonly pins: readonly PointRef[]; readonly scale: 1 | -1 }
  | { readonly kind: 'p'; readonly part: string };

/** The meter reads at most this many probes at once (TD §18.2 budget). */
export const MAX_METER_PROBES = 8;
/** Oscilloscope channels (FR-SIM-14). */
export const MAX_SCOPE_CHANNELS = 4;
/** Fine mode keeps at most this many sub-step samples per slice and channel (TD §18.3). */
export const MAX_FINE_PER_SLICE = 64;

/** Why an ohms request has no value: running, OL (`open`), nothing to measure, an unsimulated point. */
export type OhmsRefusal = 'running' | 'open' | 'not-loaded' | 'unresolved';

/** Damageable parts the post-mortem black box watches at most (TD §18.8 memory cap). */
export const BLACKBOX_MAX_PARTS = 64;

/** Instruments sharing the measurement channel: multimeter (IT-2) and oscilloscope (IT-3). */
export type MeasureChannel = 'meter' | 'scope';

export interface PartInfo {
  readonly id: string;
  /** Catalogue type id (i18n: `components:<type>.name`). */
  readonly type: string;
  readonly inputs: readonly {
    readonly name: string;
    readonly type: 'boolean' | 'number';
    readonly min?: number;
    readonly max?: number;
    readonly default: number | boolean;
  }[];
}

/** Floor paint, as in the arena spec (luminance 0 = black … 1 = white). */
export type FloorPaint =
  | {
      readonly kind: 'polyline';
      readonly points: readonly { readonly x: number; readonly y: number }[];
      readonly closed?: boolean;
      readonly widthMm: number;
      readonly value: number;
    }
  | {
      readonly kind: 'rect';
      readonly min: { readonly x: number; readonly y: number };
      readonly max: { readonly x: number; readonly y: number };
      readonly value: number;
    }
  | {
      readonly kind: 'circle';
      readonly center: { readonly x: number; readonly y: number };
      readonly radiusM: number;
      readonly value: number;
    };

/** The arena as vectors (metres, y up): what the 2D view and the arena picker draw. */
export interface ArenaScene {
  readonly widthM: number;
  readonly heightM: number;
  readonly floor: { readonly background: number; readonly strokes: readonly FloorPaint[] };
  readonly perimeterWalls: boolean;
  /** Walls and blocks at their initial pose; dynamic ones move (live poses in `Frame.obstacles`). */
  readonly obstacles: readonly {
    readonly id: string;
    readonly shape:
      | { readonly kind: 'box'; readonly widthM: number; readonly heightM: number }
      | { readonly kind: 'circle'; readonly radiusM: number };
    readonly x: number;
    readonly y: number;
    readonly angle: number;
    readonly dynamic: boolean;
  }[];
  readonly zones: readonly {
    readonly id: string;
    readonly kind: string;
    readonly x: number;
    readonly y: number;
    readonly radiusM: number;
  }[];
}

export interface RobotScene {
  readonly footprint: readonly { readonly x: number; readonly y: number }[];
  readonly wheels: readonly { readonly x: number; readonly y: number; readonly radiusM: number }[];
  readonly caster: { readonly x: number; readonly y: number };
  /** Parts mounted on the chassis, in the robot frame (m, rad): where overlays draw sensor readings. */
  readonly mounts: readonly {
    readonly id: string;
    readonly type: string;
    readonly x: number;
    readonly y: number;
    readonly angle: number;
    /**
     * On a servo horn: the pose above is with the horn centred; the part turns about the pivot (m) by
     * the servo's `angleDeg` − 90° (counter-clockwise, 180° = left).
     */
    readonly onServo?: { readonly id: string; readonly pivotX: number; readonly pivotY: number };
  }[];
  /** Centre of mass in the robot frame (m), from where everything is mounted (FR-ARN-09). */
  readonly centerOfMass?: { readonly x: number; readonly y: number };
}

export interface SceneInfo {
  /** The built-in demo, or null for a project load. */
  readonly scenario: ScenarioId | null;
  readonly title: string;
  readonly kind: 'arena' | 'bench';
  readonly parts: readonly PartInfo[];
  /** MCU pins shown in the pin table. */
  readonly pins: readonly string[];
  readonly arena?: ArenaScene;
  readonly robot?: RobotScene;
  /** Wiring findings computed before running (FR-SAF-01). */
  readonly staticFindings: readonly FindingView[];
  /** The firmware talks over the UART: the Lab shows a Serial Monitor. */
  readonly serial: boolean;
  /** The project's source files (what the firmware was built from). */
  readonly code: readonly SourceFile[];
  /** The loaded document itself, so an editor can open a demo (or the running project). */
  readonly project: ProjectDocument;
}

/** How a logic-analyzer capture began: its pins and their levels at `cycle`. */
export interface ProbeStart {
  readonly pins: readonly string[];
  readonly cycle: number;
  readonly clockHz: number;
  readonly levels: readonly (0 | 1)[];
}

/** Bytes the firmware transmitted during one slice at one baud rate (0 = transmitter off). */
export interface SerialChunk {
  readonly slice: number;
  readonly baud: number;
  readonly bytes: Uint8Array;
}

export interface PinView {
  readonly mode: 'input' | 'input_pullup' | 'output';
  /** Driven level for outputs; level the MCU reads (VIL/VIH thresholds) for inputs. */
  readonly level: 0 | 1;
  /** Pin voltage (V). */
  readonly volts: number;
  /** PWM duty ratio (0–1) and frequency (Hz) while a timer drives the pin. */
  readonly duty?: number;
  readonly freqHz?: number;
  /** Nothing is wired to the pin: values are the MCU's ideal ones. */
  readonly unwired?: true;
  /** An input with no pull-up and nothing driving it: its reading is undefined on real hardware. */
  readonly floating?: true;
}

/** The part of a {@link Frame} carried by binary snapshots. */
export type HotFrame = Pick<
  Frame,
  'seq' | 'simTime' | 'rtf' | 'running' | 'parts' | 'pins' | 'robot' | 'obstacles' | 'challenge' | 'view'
>;

/** What the UI renders: the latest snapshot merged with the state carried by events. */
export interface Frame {
  readonly seq: number;
  readonly simTime: number;
  /** Simulated seconds per wall second over the last frame interval. */
  readonly rtf: number;
  readonly running: boolean;
  /**
   * Seek generation when the frame comes from an IT-9 past view; absent for live frames. A frame
   * whose tag does not match the client's mode is stale and must be dropped (transport coalescing
   * can deliver it after a newer seek, `seekLive` or `fork`).
   */
  readonly view?: number;
  readonly parts: Readonly<Record<string, unknown>>;
  readonly pins: Readonly<Record<string, PinView>>;
  readonly robot?: {
    readonly x: number;
    readonly y: number;
    readonly angle: number;
    /** Line-sensor spots in world coordinates with their digital reading (1 = black). */
    readonly sensors: readonly { readonly x: number; readonly y: number; readonly black: boolean }[];
  };
  /** Live poses of pushable arena objects (live view only; traces do not carry them). */
  readonly obstacles?: Readonly<
    Record<string, { readonly x: number; readonly y: number; readonly angle: number }>
  >;
  readonly faults: readonly { readonly code: string; readonly componentId: string }[];
  /** Runtime findings latched so far (FR-SAF-04). */
  readonly findings: readonly FindingView[];
  /** Ids of damaged parts and MCU pins (FR-SIM-10). */
  readonly damaged: { readonly parts: readonly string[]; readonly pins: readonly string[] };
  /** Arena challenge progress / outcome (FR-ARN-11), when the scenario has one. */
  readonly challenge?: ChallengeView;
}

export interface ChallengeNodeView {
  readonly type: string;
  readonly status: 'pending' | 'met' | 'failed';
  readonly final: boolean;
  readonly params: Readonly<Record<string, number | string>>;
  readonly children?: readonly ChallengeNodeView[];
}

export interface ChallengeView {
  readonly id: string;
  readonly status: 'running' | 'success' | 'failure';
  readonly decidedAt: number | null;
  readonly tree: ChallengeNodeView;
  readonly score: {
    readonly total: number;
    readonly max: number;
    readonly lines: readonly { readonly type: string; readonly weight: number; readonly points: number }[];
  } | null;
  /** Checkpoints passed on the current lap, and the zone the robot must reach next. */
  readonly visitedZones: readonly string[];
  readonly nextZone: string | null;
}

export type Fault = Frame['faults'][number];
export type Damage = Frame['damaged'];

export type WorkerToMain =
  | {
      readonly type: 'loaded';
      readonly scene: SceneInfo;
      readonly seed: number;
      readonly engineVersion: string;
      /** Number of input-log entries being replayed (0 for a live run). */
      readonly replaying: number;
    }
  /** Shared snapshot buffer of the current run; replaced when snapshots outgrow it. */
  | { readonly type: 'channel'; readonly buffer: SharedArrayBuffer }
  /** One snapshot as a transferred buffer (no cross-origin isolation). */
  | { readonly type: 'snapshot'; readonly buffer: ArrayBuffer }
  /** Snapshot dictionary additions; always posted before the snapshot that needs them. */
  | { readonly type: 'dict'; readonly delta: DictDelta }
  /** UART output since the last frame, as raw bytes so the monitor can decode at its own baud. */
  | { readonly type: 'serial'; readonly chunks: readonly SerialChunk[] }
  /** All findings latched so far (sorted), sent when one was added. */
  | { readonly type: 'findings'; readonly findings: readonly FindingView[] }
  | { readonly type: 'faults'; readonly faults: readonly Fault[] }
  | { readonly type: 'damaged'; readonly damaged: Damage }
  | { readonly type: 'inputLog'; readonly log: InputLog }
  /**
   * Logic-analyzer edges since the last message as `[pinIndex, level, cycle]` triples, recorded
   * up to `until` (CPU cycle). `start` opens a new capture; `full` means it stopped recording.
   */
  | {
      readonly type: 'edges';
      readonly capture: number;
      readonly start?: ProbeStart;
      readonly data: Float64Array;
      readonly until: number;
      readonly full?: true;
    }
  /**
   * Measurement-channel readings over `slices` slices from `fromSlice` (0 slices: a sample of the paused
   * operating point). Meter: `[avg, min, max]` per probe over all slices. Scope: `[avg, min, max]` per
   * slice and channel, slice-major (`slices × channels × 3`); reading `k` was taken after slice
   * `fromSlice + k` (sim time `(fromSlice + k) ms`). Probes in `unresolved` read NaN.
   */
  | {
      readonly type: 'measures';
      readonly channel: MeasureChannel;
      readonly session: number;
      readonly fromSlice: number;
      readonly slices: number;
      readonly data: Float32Array;
      readonly unresolved?: readonly number[];
      /**
       * Scope only: PWM driving a `v` channel against GND, as `[slice, channel, freqHz, duty]` per change
       * (freqHz 0: no longer PWM). The main thread rebuilds the edges between the slice's min and max.
       */
      readonly pwm?: Float64Array;
    }
  /**
   * Fine-mode sub-step samples of the scope subscription `session`, as `[channel, t_s, value]` triples
   * in time order (≤ 64 per slice and channel, decimated by min/max beyond). `reactive` false: the
   * circuit has no sub-steps (no capacitor or inductor), so there is nothing finer than the readings.
   */
  | {
      readonly type: 'scopeFine';
      readonly session: number;
      readonly reactive: boolean;
      readonly data: Float64Array;
    }
  /** Answer to `ohms`: Ω, or null with why (`open` = over range, shown as OL). */
  | {
      readonly type: 'ohms';
      readonly id: number;
      readonly ohms: number | null;
      readonly reason?: OhmsRefusal;
    }
  /**
   * Power budget of the run (FR-SIM-15, TD §18.4): at most every 500 ms wall time and on pause.
   * `session` counts loads, so a report of a replaced run is dropped. Buckets are incremental: the
   * client replaces its series from `bucketFrom` on (0 after a 2:1 merge).
   */
  | ({ readonly type: 'energy'; readonly session: number } & EnergyReport)
  /**
   * What the black box saw before a part or pin was damaged (FR-SIM-16, TD §18.8): posted once per
   * damage record, before the `damaged` event of the same frame.
   */
  | ({ readonly type: 'postmortem' } & PostMortem)
  /**
   * `done` of `total` slices of a cooperative long-running task; `done === total` ends it. `task`
   * names what is running: `fastForward` for IT-8 replay, `seek` for IT-9. Without `task` it is a
   * fast-forward (IT-8 compatibility).
   */
  | {
      readonly type: 'progress';
      readonly done: number;
      readonly total: number;
      readonly cancelled?: true;
      readonly task?: 'fastForward' | 'seek';
    }
  /** An exact view reached its slice: the host publishes exact frames from the restored scenario now. */
  | {
      readonly type: 'seeked';
      readonly slice: number;
      readonly exact: true;
      readonly via: 'keyframe' | 'replay';
      /** Wall time the seek took (ms). */
      readonly ms: number;
      /** View generation the exact frames carry in their `view` tag (stale-frame guard). */
      readonly generation: number;
    }
  /** Timeline slider ticks: the parked live end and the keyframe slices of the run. */
  | { readonly type: 'timeline'; readonly endSlice: number; readonly keyframes: readonly number[] }
  | ({ readonly type: 'viewState'; readonly generation: number } & Pick<
      Frame,
      'findings' | 'faults' | 'damaged'
    >)
  /** The run is live again (IT-9): forked means the input log and histories were truncated at `slice`. */
  | { readonly type: 'live'; readonly slice: number; readonly forked?: true }
  | { readonly type: 'error'; readonly message: string };

/** {@link import('@robosim/sim-core').DamageRecord} as plain data (the finding as a view). */
export interface DamageRecordView {
  readonly slice: number;
  readonly simTime: number;
  readonly componentIds: readonly string[];
  readonly pins: readonly string[];
  readonly reason: string;
  readonly finding: FindingView | null;
  readonly conditionKey: string;
  /** Sim time (s) the violation started. */
  readonly conditionSince: number;
  /** MCU byte address at the damage, or null; a source line needs IT-20's line table. */
  readonly pc: number | null;
}

/** One recorded quantity of a victim. */
export interface PostMortemSeries {
  readonly key: string;
  readonly label: { readonly part: string; readonly pin: string } | { readonly mcuPin: string };
  /** Volts at the point (to GND), or amps flowing into the part's pin / the MCU pin. */
  readonly quantity: 'V' | 'A';
  /** Sample `k` covers slices `startSlice + k·intervalSlices` up to the next sample. */
  readonly startSlice: number;
  /** 10: 100 Hz averages of the always-on ring; 1: the 1 kHz ring recorded while the condition was pending. */
  readonly intervalSlices: 1 | 10;
  /** Average per sample (the value itself at 1 kHz). */
  readonly data: Float32Array;
  /** 100 Hz only: the extreme (largest |value|, signed) within each sample. */
  readonly peak?: Float32Array;
}

/** What the code was doing just before the damage (no source line before IT-20). */
export interface PostMortemCode {
  /** Last line the firmware printed (the unfinished one if it had text), or null. */
  readonly serialLine: string | null;
  /**
   * MCU pins that changed level from 50 ms before the violation began until the damage, with their level
   * after the change and how many ms before the damage it was.
   */
  readonly changedPins: readonly { readonly pin: string; readonly level: 0 | 1; readonly msBefore: number }[];
}

export interface PostMortem {
  readonly record: DamageRecordView;
  readonly series: readonly PostMortemSeries[];
  readonly code: PostMortemCode;
  /** The circuit has more damageable parts than the black box watches (the rest are not recorded). */
  readonly capped?: true;
}

/** One part's run totals in an `energy` message (mA, mW, J). */
export interface EnergyPart {
  readonly id: string;
  /** Supply current: into its power pins, or the through-current of a part without one. */
  readonly avgMa: number;
  readonly peakMa: number;
  /** < 0 for a part that delivers energy (a battery, a rail). */
  readonly avgMw: number;
  readonly peakMw: number;
  readonly joules: number;
}

/** One supply output (battery +, regulator out, board rail) in an `energy` message. */
export interface EnergySource {
  readonly id: string;
  readonly pin: string;
  /** Delivered current (mA). */
  readonly avgMa: number;
  readonly peakMa: number;
  /** 90th percentile of the bucket currents, for the pessimistic battery life. */
  readonly p90Ma: number;
  readonly ratingMa: number | null;
  /** Batteries: present state of charge 0..1. */
  readonly charge?: number;
}

/** The fields of an `energy` message the meter fills (TD §18.4). */
export interface EnergyReport {
  /** Slice the recording started at (> 0 when the panel was opened mid-run). */
  readonly fromSlice: number;
  readonly upToSlice: number;
  /** Simulated seconds recorded. */
  readonly seconds: number;
  readonly parts: readonly EnergyPart[];
  readonly sources: readonly EnergySource[];
  /** MCU pins' energy (J; < 0 while they source), so the balance closes. */
  readonly mcuJoules: number;
  readonly bucketSeconds: number;
  /** Index of the first bucket in `buckets`; 0 means the client replaces its whole series. */
  readonly bucketFrom: number;
  /** Energy per part per bucket (J), part-major: parts.length × (n − bucketFrom). */
  readonly buckets: Float32Array;
}
