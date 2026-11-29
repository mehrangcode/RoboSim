import type {
  BjtParams,
  CapacitorOptions,
  DiodeHandle,
  DiodeParams,
  InductorOptions,
  MnaSolution,
  MnaStamper,
  MosfetParams,
  NetId,
  ReactiveState,
  SourceHandle,
  TransistorHandle,
  TransistorReading,
  TransistorRegion,
  VoltageSourceOptions,
} from '../contracts.js';
import { OWNER_MCU, elementTerminalCurrents, type LedgerElement } from './ledger.js';
import { luFactor, luSolveFactored, type LuFactors } from './lu.js';

/** Conductance from every net to ground so floating nets never make the matrix singular (SPICE GMIN). */
export const GMIN = 1e-12;
/** Leakage conductance of a diode in its off region. */
export const DIODE_OFF_CONDUCTANCE = 1e-9;
/** Upper bound on PWL region-selection passes (Technical Design §5.4). */
export const MAX_DIODE_ITERATIONS = 10;
/** Passes allowed when transistors join the diodes: BJT regions plus MOSFET Newton steps. */
export const MAX_NONLINEAR_ITERATIONS = 60;
/** A MOSFET linearisation has converged when its Vgs and Vds move less than this (V). */
const MOSFET_TOLERANCE_V = 1e-6;
/** Largest Vgs change per Newton step (V), so a gate swinging rail to rail does not overshoot. */
const MOSFET_VGS_STEP_V = 2;
/** Time step of a DC solve: capacitors open, inductors short. */
export const DC_STEP = Infinity;
/** Resistance standing in for an open capacitor in a DC solve (Ω). */
const OPEN_OHMS = 1e12;
/** Steps shorter than this are "instant" re-solves (no time passes): always first order. */
const INSTANT_LIMIT_S = 1e-7;
/**
 * Local truncation error allowed per step, absolute + relative: capacitor voltages tightly (timers
 * switch on them), inductor currents (motor windings) to what a load needs.
 */
const LTE_ABS_V = 1e-3;
const LTE_REL_V = 1e-3;
const LTE_ABS_A = 1e-3;
const LTE_REL_A = 5e-3;

// Stamped elements carry the fields of their LedgerElement (kind, handle, sign), so the measurement
// ledger reads them in place without copying.
interface Conductance {
  readonly kind: 'conductance';
  readonly a: NetId;
  readonly b: NetId;
  readonly g: number;
}
interface CurrentSource {
  readonly kind: 'current';
  readonly from: NetId;
  readonly to: NetId;
  readonly amps: number;
}
/**
 * Branch element with its own current unknown I (flowing into `pos`). KVL row:
 * V(pos) − V(neg) − ratio·(V(ctrlPos) − V(ctrlNeg)) − r·I = volts. KCL: I leaves `pos` and enters
 * `returnNet`; a transformer additionally draws ratio·I from its primary.
 */
interface Branch {
  readonly kind: 'branch';
  readonly handle: SourceHandle;
  readonly pos: NetId;
  readonly neg: NetId;
  readonly volts: number;
  readonly r: number;
  readonly returnNet: NetId;
  readonly control: { readonly pos: NetId; readonly neg: NetId; readonly ratio: number } | null;
  /** Capacitor / inductor: `r` and `volts` follow from the time step and the element's state. */
  readonly reactive: Reactive | null;
}
type Reactive =
  | { readonly kind: 'C'; readonly farads: number; readonly esr: number; readonly state: ReactiveState }
  | {
      readonly kind: 'L';
      readonly henries: number;
      readonly r: number;
      readonly emf: number;
      readonly state: ReactiveState;
    };
interface Diode extends DiodeParams {
  readonly kind: 'diode';
  readonly handle: DiodeHandle;
  readonly anode: NetId;
  readonly cathode: NetId;
}
interface Bjt extends BjtParams {
  readonly kind: 'bjt';
  readonly handle: TransistorHandle;
  readonly sign: 1 | -1;
  readonly c: NetId;
  readonly b: NetId;
  readonly e: NetId;
}
interface Mosfet extends MosfetParams {
  readonly kind: 'mosfet';
  readonly handle: TransistorHandle;
  readonly sign: 1 | -1;
  readonly d: NetId;
  readonly g: NetId;
  readonly s: NetId;
}
/** Where one owner's elements start in each list; it ends where the next segment starts. */
interface OwnerSegment {
  owner: number;
  readonly g: number;
  readonly i: number;
  readonly src: number;
  readonly d: number;
  readonly dev: number;
}
type BjtRegion = 'cutoff' | 'active' | 'saturation';
/** Operating point a MOSFET is linearised around, in its own frame (N-channel signs). */
interface MosfetPoint {
  readonly vgs: number;
  readonly vds: number;
}

/** Transistor results of one solve: main / control current and region per device. */
interface TransistorResults {
  readonly main: Float64Array;
  readonly control: Float64Array;
  readonly power: Float64Array;
  readonly regions: readonly TransistorRegion[];
}
const NO_TRANSISTORS: TransistorResults = {
  main: new Float64Array(0),
  control: new Float64Array(0),
  power: new Float64Array(0),
  regions: [],
};
const CUTOFF: TransistorReading = { main: 0, control: 0, region: 'cutoff', power: 0 };

class Solution implements MnaSolution {
  constructor(
    readonly converged: boolean,
    private readonly volts: Float64Array,
    private readonly sources: Float64Array,
    private readonly diodes: Float64Array,
    private readonly devices: TransistorResults = NO_TRANSISTORS,
  ) {}

  get shape(): SolutionShape {
    return {
      nets: this.volts.length - 1,
      sources: this.sources.length,
      diodes: this.diodes.length,
      transistors: this.devices.regions.length,
    };
  }

  transistor(h: TransistorHandle): TransistorReading {
    const region = this.devices.regions[h];
    if (region === undefined) return CUTOFF;
    return {
      main: this.devices.main[h] ?? 0,
      control: this.devices.control[h] ?? 0,
      region,
      power: this.devices.power[h] ?? 0,
    };
  }

  voltage(net: NetId): number {
    return this.volts[net] ?? 0;
  }

  sourceCurrent(h: SourceHandle): number {
    return this.sources[h] ?? 0;
  }

  diodeCurrent(h: DiodeHandle): number {
    return this.diodes[h] ?? 0;
  }
}

/**
 * Time-averaged operating point for PWM (Technical Design §5.4): `base` has every PWM source low and
 * each part has exactly one PWM source high, so avg = base + Σ dutyᵢ·(partᵢ − base). Exact when the
 * PWM-driven sub-circuits are independent (separate LEDs, motor channels); an approximation otherwise.
 * All solutions must come from identically structured stamps so handles line up.
 */
export class AveragedSolution implements MnaSolution {
  readonly converged: boolean;

  constructor(
    private readonly base: MnaSolution,
    private readonly parts: readonly { readonly solution: MnaSolution; readonly duty: number }[],
  ) {
    this.converged = base.converged && parts.every((p) => p.solution.converged);
  }

  get shape(): SolutionShape | null {
    return shapeOf(this.base);
  }

  voltage(net: NetId): number {
    return this.blend((s) => s.voltage(net));
  }

  sourceCurrent(h: SourceHandle): number {
    return this.blend((s) => s.sourceCurrent(h));
  }

  diodeCurrent(h: DiodeHandle): number {
    return this.blend((s) => s.diodeCurrent(h));
  }

  /** Currents blended like everything else; the region is the base (all-low) phase's. */
  transistor(h: TransistorHandle): TransistorReading {
    return {
      main: this.blend((s) => s.transistor(h).main),
      control: this.blend((s) => s.transistor(h).control),
      region: this.base.transistor(h).region,
      power: this.blend((s) => s.transistor(h).power),
    };
  }

  /**
   * The PWM phases with their time weights (base: 1 − Σduty, each part: its duty). Non-linear readings
   * such as power must be averaged per phase: P = V·I of averaged values is wrong under PWM.
   */
  phases(): readonly { readonly solution: MnaSolution; readonly weight: number }[] {
    const rest = 1 - this.parts.reduce((sum, p) => sum + p.duty, 0);
    return [
      { solution: this.base, weight: rest },
      ...this.parts.map((p) => ({ solution: p.solution, weight: p.duty })),
    ];
  }

  private blend(read: (s: MnaSolution) => number): number {
    const b = read(this.base);
    let v = b;
    for (const p of this.parts) v += p.duty * (read(p.solution) - b);
    return v;
  }
}

/** Sizes of a solution, for blending solutions of identically structured stamps. */
export interface SolutionShape {
  readonly nets: number;
  readonly sources: number;
  readonly diodes: number;
  readonly transistors: number;
}

/**
 * Time average of the operating points of one slice (Tier B transient integration): each sub-step's
 * solution weighted by its duration. Components read it in `step`, so an LED blinked by a 555 at 1 kHz
 * shows its mean brightness and a motor sees its mean current, as with PWM averaging.
 */
export class WeightedSolution implements MnaSolution {
  private readonly volts: Float64Array;
  private readonly sources: Float64Array;
  private readonly diodes: Float64Array;
  private readonly main: Float64Array;
  private readonly control: Float64Array;
  private readonly power: Float64Array;
  private regions: TransistorRegion[] = [];
  private weight = 0;
  private allConverged = true;

  constructor(readonly shape: SolutionShape) {
    this.volts = new Float64Array(shape.nets + 1);
    this.sources = new Float64Array(shape.sources);
    this.diodes = new Float64Array(shape.diodes);
    this.main = new Float64Array(shape.transistors);
    this.control = new Float64Array(shape.transistors);
    this.power = new Float64Array(shape.transistors);
  }

  get converged(): boolean {
    return this.allConverged;
  }

  get empty(): boolean {
    return this.weight === 0;
  }

  /** Adds `s` held for `w` seconds; returns false (and ignores it) when its shape differs. */
  add(s: MnaSolution, w: number): boolean {
    const { nets, sources, diodes } = this.shape;
    if (!sameShape(shapeOf(s), this.shape)) return false;
    for (let n = 1; n <= nets; n++) this.volts[n] = (this.volts[n] ?? 0) + w * s.voltage(n);
    for (let k = 0; k < sources; k++)
      this.sources[k] = (this.sources[k] ?? 0) + w * s.sourceCurrent(k as SourceHandle);
    for (let k = 0; k < diodes; k++)
      this.diodes[k] = (this.diodes[k] ?? 0) + w * s.diodeCurrent(k as DiodeHandle);
    const regions: TransistorRegion[] = [];
    for (let k = 0; k < this.shape.transistors; k++) {
      const t = s.transistor(k as TransistorHandle);
      this.main[k] = (this.main[k] ?? 0) + w * t.main;
      this.control[k] = (this.control[k] ?? 0) + w * t.control;
      this.power[k] = (this.power[k] ?? 0) + w * t.power;
      regions.push(t.region);
    }
    this.regions = regions; // the region at the end of the slice
    this.weight += w;
    this.allConverged &&= s.converged;
    return true;
  }

  voltage(net: NetId): number {
    return this.weight > 0 ? (this.volts[net] ?? 0) / this.weight : 0;
  }

  sourceCurrent(h: SourceHandle): number {
    return this.weight > 0 ? (this.sources[h] ?? 0) / this.weight : 0;
  }

  diodeCurrent(h: DiodeHandle): number {
    return this.weight > 0 ? (this.diodes[h] ?? 0) / this.weight : 0;
  }

  transistor(h: TransistorHandle): TransistorReading {
    const region = this.regions[h];
    if (region === undefined || this.weight === 0) return CUTOFF;
    const w = this.weight;
    return {
      main: (this.main[h] ?? 0) / w,
      control: (this.control[h] ?? 0) / w,
      region,
      power: (this.power[h] ?? 0) / w,
    };
  }
}

/** Shape of a solution produced by {@link MnaCircuit} (directly, PWM-averaged or weighted), else null. */
export function shapeOf(s: MnaSolution): SolutionShape | null {
  const shaped = s as Partial<{ shape: SolutionShape }>;
  return shaped.shape ?? null;
}

function sameShape(a: SolutionShape | null, b: SolutionShape): boolean {
  return (
    a !== null &&
    a.nets === b.nets &&
    a.sources === b.sources &&
    a.diodes === b.diodes &&
    a.transistors === b.transistors
  );
}

/** Solution of an empty / not-yet-solved circuit: every node at 0 V. */
export const ZERO_SOLUTION: MnaSolution = new Solution(
  true,
  new Float64Array(1),
  new Float64Array(0),
  new Float64Array(0),
);

// ---------------------------------------------------------------------------
// Checkpoints (IT-9, ADR-027): explicit typed records, no functions. Capture is
// a pure read; restore writes into the freshly built objects so closures and
// shared references stay valid. Keyframes never leave the worker, but the
// records stay JSON-shaped so `stateHash` can hash them.
// ---------------------------------------------------------------------------

function checkpointFail(path: string, expected: string): never {
  throw new TypeError(`Invalid MNA checkpoint: ${path} must be ${expected}`);
}

function asObject(v: unknown, path: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) checkpointFail(path, 'an object');
  return v as Record<string, unknown>;
}

function asArray(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) checkpointFail(path, 'an array');
  return v;
}

function asNumber(v: unknown, path: string): number {
  if (typeof v !== 'number') checkpointFail(path, 'a number');
  return v;
}

function asBoolean(v: unknown, path: string): boolean {
  if (typeof v !== 'boolean') checkpointFail(path, 'a boolean');
  return v;
}

function asString(v: unknown, path: string): string {
  if (typeof v !== 'string') checkpointFail(path, 'a string');
  return v;
}

function asNumbers(v: unknown, path: string): number[] {
  return asArray(v, path).map((x, i) => asNumber(x, `${path}[${i}]`));
}

function asTransistorRegion(v: unknown, path: string): TransistorRegion {
  const s = asString(v, path);
  if (s !== 'cutoff' && s !== 'active' && s !== 'saturation' && s !== 'linear')
    checkpointFail(path, 'a transistor region');
  return s;
}

/** Serialised {@link Solution}: the raw result arrays of one linear solve. */
export interface SolutionEntryPlain {
  readonly kind: 'solution';
  readonly converged: boolean;
  readonly volts: readonly number[];
  readonly sources: readonly number[];
  readonly diodes: readonly number[];
  readonly devices: {
    readonly main: readonly number[];
    readonly control: readonly number[];
    readonly power: readonly number[];
    readonly regions: readonly TransistorRegion[];
  };
}

/**
 * Serialised {@link AveragedSolution}: `base` and the parts' `solution` are indices into the
 * snapshot's `entries`, so solutions shared between phases stay one object after restore.
 */
export interface SolutionEntryAveraged {
  readonly kind: 'averaged';
  readonly base: number;
  readonly parts: readonly { readonly solution: number; readonly duty: number }[];
}

/** Serialised {@link WeightedSolution}: the unnormalised sums, so accumulation can continue exactly. */
export interface SolutionEntryWeighted {
  readonly kind: 'weighted';
  readonly shape: SolutionShape;
  readonly volts: readonly number[];
  readonly sources: readonly number[];
  readonly diodes: readonly number[];
  readonly main: readonly number[];
  readonly control: readonly number[];
  readonly power: readonly number[];
  readonly regions: readonly TransistorRegion[];
  readonly weight: number;
  readonly converged: boolean;
}

export type SolutionEntry = SolutionEntryPlain | SolutionEntryAveraged | SolutionEntryWeighted;

/**
 * Serialised solution graph (ADR-027): every distinct solution exactly once in `entries`, indexed
 * by position; `root` is the top-level solution. Aliases are preserved because shared sub-solutions
 * (a PWM phase reused as another part's base) serialise to one entry.
 */
export interface SolutionSnapshot {
  readonly kind: 'mna-solutions';
  readonly entries: readonly SolutionEntry[];
  readonly root: number;
}

// Mirrors of the classes' private fields, used only inside this module; the round-trip tests keep
// them honest. TypeScript-private compiles to plain properties, and these casts never leave the file.
interface SolutionFields {
  readonly converged: boolean;
  readonly volts: Float64Array;
  readonly sources: Float64Array;
  readonly diodes: Float64Array;
  readonly devices: TransistorResults;
}
interface AveragedFields {
  readonly base: MnaSolution;
  readonly parts: readonly { readonly solution: MnaSolution; readonly duty: number }[];
}
interface WeightedFields {
  readonly volts: Float64Array;
  readonly sources: Float64Array;
  readonly diodes: Float64Array;
  readonly main: Float64Array;
  readonly control: Float64Array;
  readonly power: Float64Array;
  regions: TransistorRegion[];
  weight: number;
  allConverged: boolean;
}

function solutionEntryOf(s: MnaSolution, intern: (x: MnaSolution) => number): SolutionEntry {
  if (s instanceof Solution) {
    const f = s as unknown as SolutionFields;
    return {
      kind: 'solution',
      converged: f.converged,
      volts: Array.from(f.volts),
      sources: Array.from(f.sources),
      diodes: Array.from(f.diodes),
      devices: {
        main: Array.from(f.devices.main),
        control: Array.from(f.devices.control),
        power: Array.from(f.devices.power),
        regions: [...f.devices.regions],
      },
    };
  }
  if (s instanceof AveragedSolution) {
    const f = s as unknown as AveragedFields;
    return {
      kind: 'averaged',
      base: intern(f.base),
      parts: f.parts.map((p) => ({ solution: intern(p.solution), duty: p.duty })),
    };
  }
  if (s instanceof WeightedSolution) {
    const f = s as unknown as WeightedFields;
    return {
      kind: 'weighted',
      shape: { ...s.shape },
      volts: Array.from(f.volts),
      sources: Array.from(f.sources),
      diodes: Array.from(f.diodes),
      main: Array.from(f.main),
      control: Array.from(f.control),
      power: Array.from(f.power),
      regions: [...f.regions],
      weight: f.weight,
      converged: f.allConverged,
    };
  }
  // Like the generic state walker, a foreign implementation is a refusal, never a partial capture.
  throw new TypeError('snapshotSolution only supports solutions produced by MnaCircuit');
}

/**
 * Serialises a solution produced by {@link MnaCircuit} (direct, PWM-averaged or time-weighted,
 * including {@link ZERO_SOLUTION}) into an explicit typed record without functions (ADR-027).
 */
export function snapshotSolution(s: MnaSolution): unknown {
  const ids = new Map<MnaSolution, number>();
  const entries: SolutionEntry[] = [];
  const intern = (sol: MnaSolution): number => {
    const seen = ids.get(sol);
    if (seen !== undefined) return seen;
    const id = ids.size;
    ids.set(sol, id);
    entries[id] = solutionEntryOf(sol, intern);
    return id;
  };
  const snapshot: SolutionSnapshot = { kind: 'mna-solutions', entries, root: intern(s) };
  return snapshot;
}

function asSolutionShape(v: unknown, path: string): SolutionShape {
  const o = asObject(v, path);
  return {
    nets: asNumber(o['nets'], `${path}.nets`),
    sources: asNumber(o['sources'], `${path}.sources`),
    diodes: asNumber(o['diodes'], `${path}.diodes`),
    transistors: asNumber(o['transistors'], `${path}.transistors`),
  };
}

function asSolutionEntry(v: unknown, path: string): SolutionEntry {
  const o = asObject(v, path);
  const kind = asString(o['kind'], `${path}.kind`);
  if (kind === 'solution') {
    const dev = asObject(o['devices'], `${path}.devices`);
    return {
      kind,
      converged: asBoolean(o['converged'], `${path}.converged`),
      volts: asNumbers(o['volts'], `${path}.volts`),
      sources: asNumbers(o['sources'], `${path}.sources`),
      diodes: asNumbers(o['diodes'], `${path}.diodes`),
      devices: {
        main: asNumbers(dev['main'], `${path}.devices.main`),
        control: asNumbers(dev['control'], `${path}.devices.control`),
        power: asNumbers(dev['power'], `${path}.devices.power`),
        regions: asArray(dev['regions'], `${path}.devices.regions`).map((r, i) =>
          asTransistorRegion(r, `${path}.devices.regions[${i}]`),
        ),
      },
    };
  }
  if (kind === 'averaged') {
    return {
      kind,
      base: asNumber(o['base'], `${path}.base`),
      parts: asArray(o['parts'], `${path}.parts`).map((p, i) => {
        const part = asObject(p, `${path}.parts[${i}]`);
        return {
          solution: asNumber(part['solution'], `${path}.parts[${i}].solution`),
          duty: asNumber(part['duty'], `${path}.parts[${i}].duty`),
        };
      }),
    };
  }
  if (kind === 'weighted') {
    return {
      kind,
      shape: asSolutionShape(o['shape'], `${path}.shape`),
      volts: asNumbers(o['volts'], `${path}.volts`),
      sources: asNumbers(o['sources'], `${path}.sources`),
      diodes: asNumbers(o['diodes'], `${path}.diodes`),
      main: asNumbers(o['main'], `${path}.main`),
      control: asNumbers(o['control'], `${path}.control`),
      power: asNumbers(o['power'], `${path}.power`),
      regions: asArray(o['regions'], `${path}.regions`).map((r, i) =>
        asTransistorRegion(r, `${path}.regions[${i}]`),
      ),
      weight: asNumber(o['weight'], `${path}.weight`),
      converged: asBoolean(o['converged'], `${path}.converged`),
    };
  }
  return checkpointFail(`${path}.kind`, '"solution", "averaged" or "weighted"');
}

function buildSolutionEntry(
  e: SolutionEntry,
  build: (index: number) => MnaSolution,
  path: string,
): MnaSolution {
  if (e.kind === 'solution')
    return new Solution(
      e.converged,
      Float64Array.from(e.volts),
      Float64Array.from(e.sources),
      Float64Array.from(e.diodes),
      {
        main: Float64Array.from(e.devices.main),
        control: Float64Array.from(e.devices.control),
        power: Float64Array.from(e.devices.power),
        regions: [...e.devices.regions],
      },
    );
  if (e.kind === 'averaged')
    return new AveragedSolution(
      build(e.base),
      e.parts.map((p) => ({ solution: build(p.solution), duty: p.duty })),
    );
  const w = new WeightedSolution(e.shape);
  const f = w as unknown as WeightedFields;
  const arrays: readonly [Float64Array, readonly number[], string][] = [
    [f.volts, e.volts, 'volts'],
    [f.sources, e.sources, 'sources'],
    [f.diodes, e.diodes, 'diodes'],
    [f.main, e.main, 'main'],
    [f.control, e.control, 'control'],
    [f.power, e.power, 'power'],
  ];
  for (const [target, values, name] of arrays) {
    if (target.length !== values.length)
      checkpointFail(`${path}.${name}`, `${target.length} numbers for this shape`);
    target.set(values);
  }
  if (e.regions.length !== e.shape.transistors)
    checkpointFail(`${path}.regions`, `${e.shape.transistors} entries for this shape`);
  f.regions = [...e.regions];
  f.weight = e.weight;
  f.allConverged = e.converged;
  return w;
}

/** Restores a solution serialised by {@link snapshotSolution}; throws TypeError on any other input. */
export function restoreSolution(state: unknown): MnaSolution {
  const o = asObject(state, 'solution');
  if (asString(o['kind'], 'solution.kind') !== 'mna-solutions')
    checkpointFail('solution.kind', '"mna-solutions"');
  const entries = asArray(o['entries'], 'solution.entries').map((e, i) =>
    asSolutionEntry(e, `solution.entries[${i}]`),
  );
  const root = asNumber(o['root'], 'solution.root');
  if (!Number.isInteger(root) || root < 0 || root >= entries.length)
    checkpointFail('solution.root', `an entry index in 0..${entries.length - 1}`);
  const built: (MnaSolution | undefined)[] = new Array(entries.length);
  const building = new Set<number>();
  const build = (index: number): MnaSolution => {
    const done = built[index];
    if (done) return done;
    const e = entries[index];
    if (!e || building.has(index)) checkpointFail('solution.entries', 'an acyclic index graph');
    building.add(index);
    const s = buildSolutionEntry(e as SolutionEntry, build, `solution.entries[${index}]`);
    building.delete(index);
    built[index] = s;
    return s;
  };
  return build(root);
}

/**
 * Serialised reactive branch parameters. The element's {@link ReactiveState} belongs to the part
 * that stamped it, so the checkpoint stores only `ref`, the key the owner walker captured it under
 * (ADR-027); restore rebinds the reference and never copies the values here.
 */
export interface ReactiveRefC {
  readonly kind: 'C';
  readonly farads: number;
  readonly esr: number;
  readonly ref: string;
}
export interface ReactiveRefL {
  readonly kind: 'L';
  readonly henries: number;
  readonly r: number;
  readonly emf: number;
  readonly ref: string;
}

/** Serialised stamp lists, warm start and owner segments of {@link MnaCircuit} (IT-9, ADR-027). */
export interface MnaCircuitState {
  readonly kind: 'mna-circuit';
  readonly version: 1;
  readonly netCount: number;
  readonly conductances: readonly { readonly a: NetId; readonly b: NetId; readonly g: number }[];
  readonly currents: readonly { readonly from: NetId; readonly to: NetId; readonly amps: number }[];
  readonly sources: readonly {
    readonly pos: NetId;
    readonly neg: NetId;
    readonly volts: number;
    readonly r: number;
    readonly returnNet: NetId;
    readonly control: { readonly pos: NetId; readonly neg: NetId; readonly ratio: number } | null;
    readonly reactive: ReactiveRefC | ReactiveRefL | null;
  }[];
  readonly diodes: readonly {
    readonly anode: NetId;
    readonly cathode: NetId;
    readonly vf: number;
    readonly rs: number;
  }[];
  readonly devices: readonly (
    | {
        readonly kind: 'bjt';
        readonly polarity: 'npn' | 'pnp';
        readonly beta: number;
        readonly vbe: number;
        readonly rb: number;
        readonly vceSat: number;
        readonly rceSat: number;
        readonly c: NetId;
        readonly b: NetId;
        readonly e: NetId;
      }
    | {
        readonly kind: 'mosfet';
        readonly polarity: 'n' | 'p';
        readonly vth: number;
        readonly k: number;
        readonly gateScale: number | null;
        readonly d: NetId;
        readonly g: NetId;
        readonly s: NetId;
      }
  )[];
  /** Indices into `sources` of the capacitors and inductors. */
  readonly reactive: readonly number[];
  /** Diode warm start, BJT regions and MOSFET operating points of the last solve. */
  readonly regions: readonly boolean[];
  readonly deviceRegions: readonly ('cutoff' | 'active' | 'saturation')[];
  readonly devicePoints: readonly { readonly vgs: number; readonly vds: number }[];
  readonly segments: readonly {
    readonly owner: number;
    readonly g: number;
    readonly i: number;
    readonly src: number;
    readonly d: number;
    readonly dev: number;
  }[];
}

/**
 * Modified nodal analysis at DC operating points (Technical Design §5.4). Components stamp elements
 * via the {@link MnaStamper} API; {@link solve} assembles and solves A·x = z, iterating diode regions.
 * Unknowns: node voltages for nets 1..N, then one branch current per voltage source.
 */
export class MnaCircuit implements MnaStamper {
  private conductances: Conductance[] = [];
  private currents: CurrentSource[] = [];
  private sources: Branch[] = [];
  private diodes: Diode[] = [];
  /** Transistors in stamp order: a BJT or a MOSFET per handle. */
  private devices: (Bjt | Mosfet)[] = [];
  /** Indices into `sources` of capacitors and inductors. */
  private reactive: number[] = [];
  /** Diode regions from the previous solve, used as the starting guess (warm start). */
  private regions: boolean[] = [];
  /** Transistor regions and MOSFET operating points from the previous solve (warm start). */
  private deviceRegions: BjtRegion[] = [];
  private devicePoints: MosfetPoint[] = [];
  /** Last factored system matrix (a copy, compared bit for bit) and its LU factors. */
  private factored: { readonly matrix: Float64Array; readonly lu: LuFactors } | null = null;
  private work = new Float64Array(0);
  /**
   * Owner segments of the present stamp (ADR-026 measurement ledger): a component index, OWNER_MCU or
   * OWNER_PROBE per contiguous run of stamps. Bookkeeping only; it never enters the matrix.
   */
  private segments: OwnerSegment[] = [{ owner: OWNER_MCU, g: 0, i: 0, src: 0, d: 0, dev: 0 }];

  constructor(readonly netCount: number) {}

  /** Drops all stamped elements; call before restamping after a change. */
  clear(): void {
    this.conductances = [];
    this.currents = [];
    this.sources = [];
    this.diodes = [];
    this.devices = [];
    this.reactive = [];
    this.segments = [{ owner: OWNER_MCU, g: 0, i: 0, src: 0, d: 0, dev: 0 }];
  }

  /** Elements stamped from now on belong to `owner` (component index, OWNER_MCU or OWNER_PROBE). */
  beginOwner(owner: number): void {
    const last = this.segments[this.segments.length - 1];
    const here = {
      owner,
      g: this.conductances.length,
      i: this.currents.length,
      src: this.sources.length,
      d: this.diodes.length,
      dev: this.devices.length,
    };
    // An owner that stamped nothing leaves no segment behind.
    if (
      last &&
      last.g === here.g &&
      last.i === here.i &&
      last.src === here.src &&
      last.d === here.d &&
      last.dev === here.dev
    )
      last.owner = owner;
    else this.segments.push(here);
  }

  /**
   * Calls `fn` with every element `owner` stamped in the present stamp. Describes the last stamp: in a
   * transient slice that is the end-of-slice stamp while the published solution is the slice average;
   * exact for parts whose conductances do not change between sub-steps.
   */
  forEachElementOf(owner: number, fn: (el: LedgerElement) => void): void {
    const segs = this.segments;
    for (let j = 0; j < segs.length; j++) {
      const seg = segs[j] as OwnerSegment;
      if (seg.owner !== owner) continue;
      const next = segs[j + 1];
      const lists = [this.conductances, this.currents, this.sources, this.diodes, this.devices] as const;
      const starts = [seg.g, seg.i, seg.src, seg.d, seg.dev];
      const ends = next ? [next.g, next.i, next.src, next.d, next.dev] : lists.map((l) => l.length);
      for (let l = 0; l < 5; l++) {
        const list = lists[l] as readonly LedgerElement[];
        for (let k = starts[l] ?? 0, e = ends[l] ?? 0; k < e; k++) fn(list[k] as LedgerElement);
      }
    }
  }

  /** The elements `owner` stamped (see {@link forEachElementOf}). */
  elementsOf(owner: number): LedgerElement[] {
    const out: LedgerElement[] = [];
    this.forEachElementOf(owner, (el) => out.push(el));
    return out;
  }

  // Reusable accumulator for the per-slice reads below: no closure or array per call (TD §18.2 budget).
  private readonly acc = { net: 0 as NetId, sum: 0, s: null as MnaSolution | null };
  private readonly addCurrent = (n: NetId, amps: number): void => {
    if (n === this.acc.net) this.acc.sum += amps;
  };
  private readonly addPower = (n: NetId, amps: number): void => {
    this.acc.sum += (this.acc.s?.voltage(n) ?? 0) * amps;
  };

  /** Feeds every terminal current of `owner`'s elements to `emit`, walking its segments in place. */
  private visit(owner: number, s: MnaSolution, emit: (n: NetId, amps: number) => void): void {
    const segs = this.segments;
    for (let j = 0; j < segs.length; j++)
      if ((segs[j] as OwnerSegment).owner === owner) this.visitSegment(j, s, emit);
  }

  private visitSegment(j: number, s: MnaSolution, emit: (n: NetId, amps: number) => void): void {
    const seg = this.segments[j] as OwnerSegment;
    const next = this.segments[j + 1];
    for (let k = seg.g, e = next ? next.g : this.conductances.length; k < e; k++)
      elementTerminalCurrents(this.conductances[k] as Conductance, s, emit);
    for (let k = seg.i, e = next ? next.i : this.currents.length; k < e; k++)
      elementTerminalCurrents(this.currents[k] as CurrentSource, s, emit);
    for (let k = seg.src, e = next ? next.src : this.sources.length; k < e; k++)
      elementTerminalCurrents(this.sources[k] as Branch, s, emit);
    for (let k = seg.d, e = next ? next.d : this.diodes.length; k < e; k++)
      elementTerminalCurrents(this.diodes[k] as Diode, s, emit);
    for (let k = seg.dev, e = next ? next.dev : this.devices.length; k < e; k++)
      elementTerminalCurrents(this.devices[k] as Bjt | Mosfet, s, emit);
  }

  /**
   * Adds `h` × the power each watched owner absorbs in `s` (W) to `out[slotOf(owner)]` in one pass over
   * the ledger; owners with a slot < 0 are skipped. The per-sub-step energy integration (TD §18.4).
   */
  addOwnerPowers(s: MnaSolution, slotOf: (owner: number) => number, out: Float64Array, h: number): void {
    const segs = this.segments;
    this.acc.s = s;
    for (let j = 0; j < segs.length; j++) {
      const slot = slotOf((segs[j] as OwnerSegment).owner);
      if (slot < 0) continue;
      this.acc.sum = 0;
      this.visitSegment(j, s, this.addPower);
      out[slot] = (out[slot] ?? 0) + h * this.acc.sum;
    }
    this.acc.s = null;
  }

  /** Current flowing from `net` into the elements `owner` stamped (A). */
  terminalCurrent(owner: number, net: NetId, s: MnaSolution): number {
    this.acc.net = net;
    this.acc.sum = 0;
    this.visit(owner, s, this.addCurrent);
    return this.acc.sum;
  }

  /** Power absorbed by the elements `owner` stamped (W): Σ V(net)·I_in over their terminals. */
  ownerPower(owner: number, s: MnaSolution): number {
    this.acc.s = s;
    this.acc.sum = 0;
    this.visit(owner, s, this.addPower);
    this.acc.s = null;
    return this.acc.sum;
  }

  /** Owners with at least one element in the present stamp. */
  ownerIds(): Set<number> {
    const out = new Set<number>();
    for (const seg of this.segments) {
      let any = false;
      this.forEachElementOf(seg.owner, () => (any = true));
      if (any) out.add(seg.owner);
    }
    return out;
  }

  conductance(a: NetId, b: NetId, siemens: number): void {
    this.checkNet(a);
    this.checkNet(b);
    if (!(siemens >= 0) || !Number.isFinite(siemens))
      throw new RangeError(`Conductance must be finite and ≥ 0, got ${siemens}`);
    this.conductances.push({ kind: 'conductance', a, b, g: siemens });
  }

  /** Convenience for resistors (Ω). */
  resistor(a: NetId, b: NetId, ohms: number): void {
    if (!(ohms > 0)) throw new RangeError(`Resistance must be > 0, got ${ohms}`);
    this.conductance(a, b, 1 / ohms);
  }

  currentSource(from: NetId, to: NetId, amps: number): void {
    this.checkNet(from);
    this.checkNet(to);
    this.currents.push({ kind: 'current', from, to, amps });
  }

  voltageSource(
    pos: NetId,
    neg: NetId,
    volts: number,
    seriesResistance = 0,
    options: VoltageSourceOptions = {},
  ): SourceHandle {
    this.checkNet(pos);
    this.checkNet(neg);
    const returnNet = options.supplyFrom ?? neg;
    this.checkNet(returnNet);
    if (!(seriesResistance >= 0))
      throw new RangeError(`Series resistance must be ≥ 0, got ${seriesResistance}`);
    const handle = this.sources.length as SourceHandle;
    this.sources.push({
      kind: 'branch',
      handle,
      pos,
      neg,
      volts,
      r: seriesResistance,
      returnNet,
      control: null,
      reactive: null,
    });
    return handle;
  }

  transformer(
    primaryPos: NetId,
    primaryNeg: NetId,
    secondaryPos: NetId,
    secondaryNeg: NetId,
    ratio: number,
    options: { readonly seriesResistance?: number; readonly offsetV?: number } = {},
  ): SourceHandle {
    for (const n of [primaryPos, primaryNeg, secondaryPos, secondaryNeg]) this.checkNet(n);
    const r = options.seriesResistance ?? 0;
    if (!(r >= 0)) throw new RangeError(`Series resistance must be ≥ 0, got ${r}`);
    if (!Number.isFinite(ratio)) throw new RangeError(`Transformer ratio must be finite, got ${ratio}`);
    this.sources.push({
      kind: 'branch',
      handle: this.sources.length as SourceHandle,
      pos: secondaryPos,
      neg: secondaryNeg,
      volts: -(options.offsetV ?? 0),
      r,
      returnNet: secondaryNeg,
      control: { pos: primaryPos, neg: primaryNeg, ratio },
      reactive: null,
    });
    return (this.sources.length - 1) as SourceHandle;
  }

  diode(anode: NetId, cathode: NetId, params: DiodeParams): DiodeHandle {
    this.checkNet(anode);
    this.checkNet(cathode);
    if (!(params.rs > 0)) throw new RangeError(`Diode series resistance must be > 0, got ${params.rs}`);
    const handle = this.diodes.length as DiodeHandle;
    this.diodes.push({ kind: 'diode', handle, anode, cathode, vf: params.vf, rs: params.rs });
    return handle;
  }

  bjt(collector: NetId, base: NetId, emitter: NetId, params: BjtParams): TransistorHandle {
    for (const n of [collector, base, emitter]) this.checkNet(n);
    if (!(params.beta > 0) || !(params.rb > 0) || !(params.rceSat > 0))
      throw new RangeError('BJT beta, rb and rceSat must be > 0');
    const handle = this.devices.length as TransistorHandle;
    const sign = params.polarity === 'npn' ? 1 : -1;
    this.devices.push({ ...params, kind: 'bjt', handle, sign, c: collector, b: base, e: emitter });
    return handle;
  }

  mosfet(drain: NetId, gate: NetId, source: NetId, params: MosfetParams): TransistorHandle {
    for (const n of [drain, gate, source]) this.checkNet(n);
    if (!(params.k > 0)) throw new RangeError(`MOSFET k must be > 0, got ${params.k}`);
    const handle = this.devices.length as TransistorHandle;
    const sign = params.polarity === 'n' ? 1 : -1;
    this.devices.push({ ...params, kind: 'mosfet', handle, sign, d: drain, g: gate, s: source });
    return handle;
  }

  capacitor(
    a: NetId,
    b: NetId,
    farads: number,
    state: ReactiveState,
    options: CapacitorOptions = {},
  ): SourceHandle {
    this.checkNet(a);
    this.checkNet(b);
    if (!(farads > 0) || !Number.isFinite(farads))
      throw new RangeError(`Capacitance must be finite and > 0, got ${farads}`);
    const esr = options.esr ?? 0;
    if (!(esr >= 0)) throw new RangeError(`ESR must be ≥ 0, got ${esr}`);
    return this.pushReactive(a, b, { kind: 'C', farads, esr, state });
  }

  inductor(
    a: NetId,
    b: NetId,
    henries: number,
    state: ReactiveState,
    options: InductorOptions = {},
  ): SourceHandle {
    this.checkNet(a);
    this.checkNet(b);
    if (!(henries > 0) || !Number.isFinite(henries))
      throw new RangeError(`Inductance must be finite and > 0, got ${henries}`);
    const r = options.seriesResistance ?? 0;
    if (!(r >= 0)) throw new RangeError(`Series resistance must be ≥ 0, got ${r}`);
    return this.pushReactive(a, b, { kind: 'L', henries, r, emf: options.emf ?? 0, state });
  }

  /** Number of capacitors and inductors in the present stamp; > 0 means the circuit needs time steps. */
  get reactiveCount(): number {
    return this.reactive.length;
  }

  /** Nets touched by a capacitor or inductor (ground excluded). */
  reactiveNets(): Set<NetId> {
    const nets = new Set<NetId>();
    for (const k of this.reactive) {
      const b = this.sources[k];
      if (b && b.pos !== 0) nets.add(b.pos);
      if (b && b.neg !== 0) nets.add(b.neg);
    }
    return nets;
  }

  /** Base and gate nets of the stamped transistors (ground excluded). */
  controlNets(): Set<NetId> {
    const nets = new Set<NetId>();
    for (const d of this.devices) {
      const n = isBjt(d) ? d.b : d.g;
      if (n !== 0) nets.add(n);
    }
    return nets;
  }

  /**
   * Accepts a step of length `h` that produced `s` (from `solve(h)` with the same stamp): capacitor
   * voltages and inductor currents move on, every element's `state` is updated, and the old value
   * becomes the history of the next second-order step.
   */
  commit(s: MnaSolution, h: number): void {
    if (!Number.isFinite(h)) return;
    for (const k of this.reactive) {
      const b = this.sources[k];
      const r = b?.reactive;
      if (!b || !r) continue;
      const amps = -s.sourceCurrent(k as SourceHandle);
      const { a0, a1, a2 } = bdf(r.state, h);
      if (r.kind === 'C') {
        // I = C·(a0·v' + a1·v + a2·v_prev)  →  the new capacitance voltage v'.
        const prev = r.state.history?.value ?? 0;
        const next = (amps / r.farads - a1 * r.state.volts - a2 * prev) / a0;
        r.state.history = { value: r.state.volts, h };
        r.state.volts = next;
      } else {
        r.state.history = { value: r.state.amps, h };
        r.state.volts = s.voltage(b.pos) - s.voltage(b.neg);
      }
      r.state.amps = amps;
    }
  }

  /**
   * Forgets integration history after a discontinuity (an MCU edge, a comparator switching): the next
   * step is first order (backward Euler), like SPICE after a breakpoint.
   */
  restart(): void {
    for (const k of this.reactive) {
      const r = this.sources[k]?.reactive;
      if (r) r.state.history = undefined;
    }
  }

  /**
   * Checkpoint capture (IT-9, ADR-027): the stamp lists exactly as last stamped, the warm-start
   * regions, the device operating points and the owner segments, as an explicit typed record without
   * functions. Each reactive branch stores only the key `ref` returns for its {@link ReactiveState};
   * the same state object maps to one key even when several branches share it. Purely a read. The
   * LU factors and the work matrix are dropped on purpose: re-factoring the identical matrix is
   * deterministic, so the rebuilt cache is bit-identical.
   */
  exportState(ref: (reactive: ReactiveState) => string): unknown {
    const keys = new Map<ReactiveState, string>();
    const keyOf = (state: ReactiveState): string => {
      const seen = keys.get(state);
      if (seen !== undefined) return seen;
      const key = ref(state);
      if (typeof key !== 'string' || key.length === 0)
        throw new TypeError('exportState: ref must return a non-empty string per ReactiveState');
      keys.set(state, key);
      return key;
    };
    const reactiveRef = (r: Reactive): ReactiveRefC | ReactiveRefL =>
      r.kind === 'C'
        ? { kind: 'C', farads: r.farads, esr: r.esr, ref: keyOf(r.state) }
        : { kind: 'L', henries: r.henries, r: r.r, emf: r.emf, ref: keyOf(r.state) };
    const state: MnaCircuitState = {
      kind: 'mna-circuit',
      version: 1,
      netCount: this.netCount,
      conductances: this.conductances.map((c) => ({ a: c.a, b: c.b, g: c.g })),
      currents: this.currents.map((c) => ({ from: c.from, to: c.to, amps: c.amps })),
      sources: this.sources.map((b) => ({
        pos: b.pos,
        neg: b.neg,
        volts: b.volts,
        r: b.r,
        returnNet: b.returnNet,
        control: b.control ? { pos: b.control.pos, neg: b.control.neg, ratio: b.control.ratio } : null,
        reactive: b.reactive ? reactiveRef(b.reactive) : null,
      })),
      diodes: this.diodes.map((d) => ({ anode: d.anode, cathode: d.cathode, vf: d.vf, rs: d.rs })),
      devices: this.devices.map((d) =>
        isBjt(d)
          ? {
              kind: 'bjt',
              polarity: d.polarity,
              beta: d.beta,
              vbe: d.vbe,
              rb: d.rb,
              vceSat: d.vceSat,
              rceSat: d.rceSat,
              c: d.c,
              b: d.b,
              e: d.e,
            }
          : {
              kind: 'mosfet',
              polarity: d.polarity,
              vth: d.vth,
              k: d.k,
              gateScale: d.gateScale ?? null,
              d: d.d,
              g: d.g,
              s: d.s,
            },
      ),
      reactive: [...this.reactive],
      regions: [...this.regions],
      deviceRegions: [...this.deviceRegions],
      devicePoints: this.devicePoints.map((p) => ({ vgs: p.vgs, vds: p.vds })),
      segments: this.segments.map((s) => ({
        owner: s.owner,
        g: s.g,
        i: s.i,
        src: s.src,
        d: s.d,
        dev: s.dev,
      })),
    };
    return state;
  }

  /**
   * Checkpoint restore (IT-9, ADR-027): replaces the stamp lists with the captured ones — nothing is
   * restamped or re-solved. `resolve` maps each reactive reference back to the freshly built part's
   * {@link ReactiveState} object, which is bound in place, so aliases shared with the component (and
   * between branches) stay shared. Throws TypeError on malformed state and RangeError when the state
   * belongs to a circuit with a different net count.
   */
  importState(state: unknown, resolve: (ref: string) => ReactiveState): void {
    const st = readCircuitState(state);
    if (st.netCount !== this.netCount)
      throw new RangeError(`MNA checkpoint is for ${st.netCount} nets, this circuit has ${this.netCount}`);
    const resolved = new Map<string, ReactiveState>();
    const stateFor = (key: string): ReactiveState => {
      const seen = resolved.get(key);
      if (seen) return seen;
      const rs = resolve(key);
      if (
        typeof rs !== 'object' ||
        rs === null ||
        typeof rs.volts !== 'number' ||
        typeof rs.amps !== 'number'
      )
        throw new TypeError(`importState: resolve("${key}") did not return a ReactiveState`);
      resolved.set(key, rs);
      return rs;
    };
    const reactiveOf = (r: ReactiveRefC | ReactiveRefL): Reactive =>
      r.kind === 'C'
        ? { kind: 'C', farads: r.farads, esr: r.esr, state: stateFor(r.ref) }
        : { kind: 'L', henries: r.henries, r: r.r, emf: r.emf, state: stateFor(r.ref) };
    // Everything is validated and resolved into locals first: a failed import changes nothing.
    const conductances = st.conductances.map((c): Conductance => {
      this.checkNet(c.a);
      this.checkNet(c.b);
      return { kind: 'conductance', a: c.a, b: c.b, g: c.g };
    });
    const currents = st.currents.map((c): CurrentSource => {
      this.checkNet(c.from);
      this.checkNet(c.to);
      return { kind: 'current', from: c.from, to: c.to, amps: c.amps };
    });
    const sources = st.sources.map((b, k): Branch => {
      for (const n of [b.pos, b.neg, b.returnNet]) this.checkNet(n);
      if (b.control) for (const n of [b.control.pos, b.control.neg]) this.checkNet(n);
      return {
        kind: 'branch',
        handle: k as SourceHandle,
        pos: b.pos,
        neg: b.neg,
        volts: b.volts,
        r: b.r,
        returnNet: b.returnNet,
        control: b.control ? { pos: b.control.pos, neg: b.control.neg, ratio: b.control.ratio } : null,
        reactive: b.reactive ? reactiveOf(b.reactive) : null,
      };
    });
    const diodes = st.diodes.map((d, i): Diode => {
      this.checkNet(d.anode);
      this.checkNet(d.cathode);
      return {
        kind: 'diode',
        handle: i as DiodeHandle,
        anode: d.anode,
        cathode: d.cathode,
        vf: d.vf,
        rs: d.rs,
      };
    });
    const devices = st.devices.map((d, i): Bjt | Mosfet => {
      if (d.kind === 'bjt') {
        for (const n of [d.c, d.b, d.e]) this.checkNet(n);
        return {
          kind: 'bjt',
          handle: i as TransistorHandle,
          polarity: d.polarity,
          beta: d.beta,
          vbe: d.vbe,
          rb: d.rb,
          vceSat: d.vceSat,
          rceSat: d.rceSat,
          sign: d.polarity === 'npn' ? 1 : -1,
          c: d.c,
          b: d.b,
          e: d.e,
        };
      }
      for (const n of [d.d, d.g, d.s]) this.checkNet(n);
      return {
        kind: 'mosfet',
        handle: i as TransistorHandle,
        polarity: d.polarity,
        vth: d.vth,
        k: d.k,
        ...(d.gateScale !== null ? { gateScale: d.gateScale } : {}),
        sign: d.polarity === 'n' ? 1 : -1,
        d: d.d,
        g: d.g,
        s: d.s,
      };
    });
    const reactive = st.reactive.map((k) => {
      if (!Number.isInteger(k) || k < 0 || k >= sources.length || !sources[k]?.reactive)
        throw new TypeError(`MNA checkpoint: reactive index ${k} does not point at a reactive branch`);
      return k;
    });
    this.conductances = conductances;
    this.currents = currents;
    this.sources = sources;
    this.diodes = diodes;
    this.devices = devices;
    this.reactive = reactive;
    this.regions = [...st.regions];
    this.deviceRegions = [...st.deviceRegions];
    this.devicePoints = st.devicePoints.map((p) => ({ vgs: p.vgs, vds: p.vds }));
    this.segments = st.segments.map((s) => ({
      owner: s.owner,
      g: s.g,
      i: s.i,
      src: s.src,
      d: s.d,
      dev: s.dev,
    }));
    // Only the rebuildable caches are dropped; the first solve re-factors the identical matrix.
    this.factored = null;
    this.work = new Float64Array(0);
    this.acc.s = null;
  }

  /**
   * Local truncation error of a backward-Euler step, relative to its tolerance (≤ 1 is acceptable).
   * `start` is the operating point at the beginning of the step with the same stamp: the second
   * derivative follows from how much the element's current (C) or voltage (L) moved across the step.
   */
  lteRatio(start: MnaSolution, end: MnaSolution, h: number): number {
    let worst = 0;
    for (const k of this.reactive) {
      const b = this.sources[k];
      const r = b?.reactive;
      if (!b || !r) continue;
      const i0 = -start.sourceCurrent(k as SourceHandle);
      const i1 = -end.sourceCurrent(k as SourceHandle);
      let ratio: number;
      if (r.kind === 'C') {
        const err = (h * Math.abs(i1 - i0)) / (2 * r.farads);
        ratio = err / (LTE_ABS_V + LTE_REL_V * Math.abs(r.state.volts));
      } else {
        const vl = (s: MnaSolution, i: number) => s.voltage(b.pos) - s.voltage(b.neg) - r.r * i - r.emf;
        const err = (h * Math.abs(vl(end, i1) - vl(start, i0))) / (2 * r.henries);
        ratio = err / (LTE_ABS_A + LTE_REL_A * Math.abs(r.state.amps));
      }
      if (ratio > worst) worst = ratio;
    }
    return worst;
  }

  private pushReactive(a: NetId, b: NetId, reactive: Reactive): SourceHandle {
    this.sources.push({
      kind: 'branch',
      handle: this.sources.length as SourceHandle,
      pos: a,
      neg: b,
      volts: 0,
      r: 0,
      returnNet: b,
      control: null,
      reactive,
    });
    this.reactive.push(this.sources.length - 1);
    return (this.sources.length - 1) as SourceHandle;
  }

  /**
   * Solves the operating point at the end of a time step of `h` seconds (backward Euler for capacitors
   * and inductors); the default is a DC solve. Element states change only through {@link commit}.
   */
  solve(h: number = DC_STEP): MnaSolution {
    if (!(h > 0)) throw new RangeError(`Time step must be > 0, got ${h}`);
    const regions = this.diodes.map((_, i) => this.regions[i] ?? false);
    const bjtRegions = this.devices.map((_, i) => this.deviceRegions[i] ?? 'cutoff');
    const points = this.devices.map((_, i) => this.devicePoints[i] ?? { vgs: 0, vds: 0 });
    // Circuits without transistors keep the diode-only bound, so their results never change.
    const limit = this.devices.length > 0 ? MAX_NONLINEAR_ITERATIONS : MAX_DIODE_ITERATIONS;
    for (let iteration = 1; iteration <= limit; iteration++) {
      const x = this.solveLinear(regions, h, bjtRegions, points);
      const volts = this.nodeVoltages(x);
      let changed = false;
      const diodeCurrents = new Float64Array(this.diodes.length);
      this.diodes.forEach((d, i) => {
        const vd = (volts[d.anode] ?? 0) - (volts[d.cathode] ?? 0);
        const on = regions[i] ?? false;
        const current = on ? (vd - d.vf) / d.rs : vd * DIODE_OFF_CONDUCTANCE;
        diodeCurrents[i] = current;
        const nextOn = on ? current >= 0 : vd > d.vf;
        if (nextOn !== on) {
          regions[i] = nextOn;
          changed = true;
        }
      });
      const devices = this.updateDevices(volts, bjtRegions, points);
      if (devices.changed) changed = true;
      if (!changed || iteration === limit) {
        this.regions = regions;
        this.deviceRegions = bjtRegions;
        this.devicePoints = points;
        const n = this.netCount;
        const sourceCurrents = new Float64Array(this.sources.length);
        this.sources.forEach((_, k) => (sourceCurrents[k] = -(x[n + k] ?? 0)));
        return new Solution(!changed, volts, sourceCurrents, diodeCurrents, devices.results);
      }
    }
    throw new Error('unreachable');
  }

  /**
   * Reads every transistor at the solved voltages: BJTs move to the region the solution implies,
   * MOSFETs take a Newton step to the new operating point. `changed` asks for another pass.
   */
  private updateDevices(
    volts: Float64Array,
    bjtRegions: BjtRegion[],
    points: MosfetPoint[],
  ): { changed: boolean; results: TransistorResults } {
    if (this.devices.length === 0) return { changed: false, results: NO_TRANSISTORS };
    let changed = false;
    const v = (net: NetId) => volts[net] ?? 0;
    const main = new Float64Array(this.devices.length);
    const control = new Float64Array(this.devices.length);
    const power = new Float64Array(this.devices.length);
    const out: TransistorRegion[] = [];
    this.devices.forEach((dev, i) => {
      if (isBjt(dev)) {
        const sg = dev.polarity === 'npn' ? 1 : -1;
        const vbe = sg * (v(dev.b) - v(dev.e));
        const vce = sg * (v(dev.c) - v(dev.e));
        const region = bjtRegions[i] ?? 'cutoff';
        const ib = region === 'cutoff' ? vbe * DIODE_OFF_CONDUCTANCE : (vbe - dev.vbe) / dev.rb;
        const ic =
          region === 'cutoff'
            ? vce * DIODE_OFF_CONDUCTANCE
            : region === 'active'
              ? dev.beta * ib
              : (vce - dev.vceSat) / dev.rceSat;
        let next: BjtRegion = region;
        if (region === 'cutoff') {
          if (vbe > dev.vbe) next = 'active';
        } else if (ib < 0) next = 'cutoff';
        else if (region === 'active' && vce < dev.vceSat) next = 'saturation';
        else if (region === 'saturation' && ic > dev.beta * ib) next = 'active';
        if (next !== region) {
          bjtRegions[i] = next;
          changed = true;
        }
        main[i] = ic;
        control[i] = ib;
        power[i] = vce * ic + vbe * ib;
        out.push(region);
      } else {
        const sg = dev.polarity === 'n' ? 1 : -1;
        const vgs = sg * (v(dev.g) - v(dev.s));
        const vds = sg * (v(dev.d) - v(dev.s));
        const op = points[i] ?? { vgs: 0, vds: 0 };
        const step = Math.max(-MOSFET_VGS_STEP_V, Math.min(MOSFET_VGS_STEP_V, vgs - op.vgs));
        const nextPoint = { vgs: op.vgs + step, vds };
        if (Math.abs(nextPoint.vgs - op.vgs) + Math.abs(nextPoint.vds - op.vds) > MOSFET_TOLERANCE_V) {
          points[i] = nextPoint;
          changed = true;
        }
        const e = mosfetAt(dev, vgs, vds);
        main[i] = e.id;
        control[i] = 0;
        power[i] = vds * e.id;
        out.push(e.region);
      }
    });
    return { changed, results: { main, control, power, regions: out } };
  }

  private solveLinear(
    diodeOn: readonly boolean[],
    h: number,
    bjtRegions: readonly BjtRegion[] = [],
    points: readonly MosfetPoint[] = [],
  ): Float64Array {
    const n = this.netCount;
    const size = n + this.sources.length;
    // One work matrix per circuit size, zeroed for every assembly (it never escapes this method).
    if (this.work.length !== size * size) this.work = new Float64Array(size * size);
    const a = this.work;
    a.fill(0);
    const z = new Float64Array(size);
    const addA = (row: NetId, col: NetId, v: number): void => {
      if (row > 0 && col > 0) a[(row - 1) * size + (col - 1)] = (a[(row - 1) * size + (col - 1)] ?? 0) + v;
    };
    const addZ = (row: NetId, v: number): void => {
      if (row > 0) z[row - 1] = (z[row - 1] ?? 0) + v;
    };
    const stampG = (p: NetId, q: NetId, g: number): void => {
      addA(p, p, g);
      addA(q, q, g);
      addA(p, q, -g);
      addA(q, p, -g);
    };
    const stampI = (from: NetId, to: NetId, amps: number): void => {
      addZ(from, -amps);
      addZ(to, amps);
    };

    for (let net = 1; net <= n; net++) addA(net, net, GMIN);
    for (const c of this.conductances) stampG(c.a, c.b, c.g);
    for (const c of this.currents) stampI(c.from, c.to, c.amps);
    this.diodes.forEach((d, i) => {
      if (diodeOn[i]) {
        // On region: I = (Vd − Vf)/Rs  ≡  conductance 1/Rs plus constant Vf/Rs injected into the anode.
        stampG(d.anode, d.cathode, 1 / d.rs);
        stampI(d.cathode, d.anode, d.vf / d.rs);
      } else {
        stampG(d.anode, d.cathode, DIODE_OFF_CONDUCTANCE);
      }
    });
    /** Current gm·(V(cp) − V(cn)) flowing from `from` through the device into `to`. */
    const stampVccs = (from: NetId, to: NetId, cp: NetId, cn: NetId, gm: number): void => {
      addA(from, cp, gm);
      addA(from, cn, -gm);
      addA(to, cp, -gm);
      addA(to, cn, gm);
    };
    this.devices.forEach((dev, i) => {
      if (isBjt(dev)) {
        const sg = dev.polarity === 'npn' ? 1 : -1;
        const region = bjtRegions[i] ?? 'cutoff';
        if (region === 'cutoff') {
          stampG(dev.b, dev.e, DIODE_OFF_CONDUCTANCE);
          stampG(dev.c, dev.e, DIODE_OFF_CONDUCTANCE);
          return;
        }
        // Base junction as an on PWL diode: Ib = (sg·Vbe − vbe) / rb, flowing b → e (NPN frame).
        stampG(dev.b, dev.e, 1 / dev.rb);
        stampI(dev.b, dev.e, (-sg * dev.vbe) / dev.rb);
        if (region === 'active') {
          // Ic = β·Ib, from c to e.
          stampVccs(dev.c, dev.e, dev.b, dev.e, dev.beta / dev.rb);
          stampI(dev.c, dev.e, (-sg * dev.beta * dev.vbe) / dev.rb);
          stampG(dev.c, dev.e, DIODE_OFF_CONDUCTANCE);
        } else {
          stampG(dev.c, dev.e, 1 / dev.rceSat);
          stampI(dev.c, dev.e, (-sg * dev.vceSat) / dev.rceSat);
        }
        return;
      }
      // MOSFET linearised at its operating point: id ≈ Id0 + gm·Δvgs + gds·Δvds (device frame).
      const sg = dev.polarity === 'n' ? 1 : -1;
      const op = points[i] ?? { vgs: 0, vds: 0 };
      const e = mosfetAt(dev, op.vgs, op.vds);
      const ieq = e.id - e.gm * op.vgs - e.gds * op.vds;
      stampG(dev.d, dev.s, e.gds + DIODE_OFF_CONDUCTANCE);
      stampVccs(dev.d, dev.s, dev.g, dev.s, e.gm);
      stampI(dev.d, dev.s, sg * ieq);
    });
    const add = (row: number, col: number, v: number): void => {
      a[row * size + col] = (a[row * size + col] ?? 0) + v;
    };
    this.sources.forEach((b, k) => {
      const m = n + k; // branch row/column, 0-based
      if (b.pos > 0) {
        add(b.pos - 1, m, 1);
        add(m, b.pos - 1, 1);
      }
      if (b.neg > 0) add(m, b.neg - 1, -1);
      if (b.returnNet > 0) add(b.returnNet - 1, m, -1);
      if (b.control) {
        const { pos, neg, ratio } = b.control;
        if (pos > 0) {
          add(m, pos - 1, -ratio);
          add(pos - 1, m, -ratio);
        }
        if (neg > 0) {
          add(m, neg - 1, ratio);
          add(neg - 1, m, ratio);
        }
      }
      const { r, volts } = b.reactive ? companion(b.reactive, h) : b;
      a[m * size + m] = -r;
      z[m] = volts;
    });

    // Integrator sub-steps of one size, with no region change, rebuild the same matrix: factor it once.
    const cached = this.factored;
    if (cached && sameBits(cached.matrix, a)) {
      luSolveFactored(cached.lu, z);
      return z;
    }
    const lu = luFactor(a.slice(), size);
    const matrix = cached?.matrix.length === a.length ? cached.matrix : new Float64Array(a.length);
    matrix.set(a);
    this.factored = { matrix, lu };
    luSolveFactored(lu, z);
    return z;
  }

  private nodeVoltages(x: Float64Array): Float64Array {
    const volts = new Float64Array(this.netCount + 1);
    volts.set(x.subarray(0, this.netCount), 1);
    return volts;
  }

  private checkNet(net: NetId): void {
    if (!Number.isInteger(net) || net < 0 || net > this.netCount) {
      throw new RangeError(`Net ${net} is outside 0..${this.netCount}`);
    }
  }
}

/** Validates a serialised {@link MnaCircuit} checkpoint, failing fast with a path to the bad field. */
function readCircuitState(state: unknown): MnaCircuitState {
  const o = asObject(state, 'circuit');
  if (asString(o['kind'], 'circuit.kind') !== 'mna-circuit') checkpointFail('circuit.kind', '"mna-circuit"');
  if (asNumber(o['version'], 'circuit.version') !== 1) checkpointFail('circuit.version', '1');
  const netCount = asNumber(o['netCount'], 'circuit.netCount');
  const net = (v: unknown, path: string): NetId => {
    const n = asNumber(v, path);
    if (!Number.isInteger(n) || n < 0) checkpointFail(path, 'a non-negative integer net');
    return n as NetId;
  };
  const obj = (v: unknown, path: string): Record<string, unknown> | null => {
    if (v === null) return null;
    return asObject(v, path);
  };
  const reactiveRef = (v: unknown, path: string): ReactiveRefC | ReactiveRefL | null => {
    if (v === null) return null;
    const r = asObject(v, path);
    const kind = asString(r['kind'], `${path}.kind`);
    if (kind === 'C')
      return {
        kind,
        farads: asNumber(r['farads'], `${path}.farads`),
        esr: asNumber(r['esr'], `${path}.esr`),
        ref: asString(r['ref'], `${path}.ref`),
      };
    if (kind === 'L')
      return {
        kind,
        henries: asNumber(r['henries'], `${path}.henries`),
        r: asNumber(r['r'], `${path}.r`),
        emf: asNumber(r['emf'], `${path}.emf`),
        ref: asString(r['ref'], `${path}.ref`),
      };
    return checkpointFail(`${path}.kind`, '"C" or "L"');
  };
  const bjtRegion = (v: unknown, path: string): 'cutoff' | 'active' | 'saturation' => {
    const s = asString(v, path);
    if (s !== 'cutoff' && s !== 'active' && s !== 'saturation') checkpointFail(path, 'a BJT region');
    return s;
  };
  return {
    kind: 'mna-circuit',
    version: 1,
    netCount,
    conductances: asArray(o['conductances'], 'circuit.conductances').map((v, i) => {
      const c = asObject(v, `circuit.conductances[${i}]`);
      return {
        a: net(c['a'], `circuit.conductances[${i}].a`),
        b: net(c['b'], `circuit.conductances[${i}].b`),
        g: asNumber(c['g'], `circuit.conductances[${i}].g`),
      };
    }),
    currents: asArray(o['currents'], 'circuit.currents').map((v, i) => {
      const c = asObject(v, `circuit.currents[${i}]`);
      return {
        from: net(c['from'], `circuit.currents[${i}].from`),
        to: net(c['to'], `circuit.currents[${i}].to`),
        amps: asNumber(c['amps'], `circuit.currents[${i}].amps`),
      };
    }),
    sources: asArray(o['sources'], 'circuit.sources').map((v, i) => {
      const b = asObject(v, `circuit.sources[${i}]`);
      const p = `circuit.sources[${i}]`;
      const control = obj(b['control'], `${p}.control`);
      return {
        pos: net(b['pos'], `${p}.pos`),
        neg: net(b['neg'], `${p}.neg`),
        volts: asNumber(b['volts'], `${p}.volts`),
        r: asNumber(b['r'], `${p}.r`),
        returnNet: net(b['returnNet'], `${p}.returnNet`),
        control: control
          ? {
              pos: net(control['pos'], `${p}.control.pos`),
              neg: net(control['neg'], `${p}.control.neg`),
              ratio: asNumber(control['ratio'], `${p}.control.ratio`),
            }
          : null,
        reactive: reactiveRef(b['reactive'], `${p}.reactive`),
      };
    }),
    diodes: asArray(o['diodes'], 'circuit.diodes').map((v, i) => {
      const d = asObject(v, `circuit.diodes[${i}]`);
      return {
        anode: net(d['anode'], `circuit.diodes[${i}].anode`),
        cathode: net(d['cathode'], `circuit.diodes[${i}].cathode`),
        vf: asNumber(d['vf'], `circuit.diodes[${i}].vf`),
        rs: asNumber(d['rs'], `circuit.diodes[${i}].rs`),
      };
    }),
    devices: asArray(o['devices'], 'circuit.devices').map((v, i) => {
      const d = asObject(v, `circuit.devices[${i}]`);
      const p = `circuit.devices[${i}]`;
      const kind = asString(d['kind'], `${p}.kind`);
      if (kind === 'bjt') {
        const polarity = asString(d['polarity'], `${p}.polarity`);
        if (polarity !== 'npn' && polarity !== 'pnp') checkpointFail(`${p}.polarity`, '"npn" or "pnp"');
        return {
          kind,
          polarity,
          beta: asNumber(d['beta'], `${p}.beta`),
          vbe: asNumber(d['vbe'], `${p}.vbe`),
          rb: asNumber(d['rb'], `${p}.rb`),
          vceSat: asNumber(d['vceSat'], `${p}.vceSat`),
          rceSat: asNumber(d['rceSat'], `${p}.rceSat`),
          c: net(d['c'], `${p}.c`),
          b: net(d['b'], `${p}.b`),
          e: net(d['e'], `${p}.e`),
        };
      }
      if (kind === 'mosfet') {
        const polarity = asString(d['polarity'], `${p}.polarity`);
        if (polarity !== 'n' && polarity !== 'p') checkpointFail(`${p}.polarity`, '"n" or "p"');
        const gateScale = d['gateScale'];
        return {
          kind,
          polarity,
          vth: asNumber(d['vth'], `${p}.vth`),
          k: asNumber(d['k'], `${p}.k`),
          gateScale: gateScale === null ? null : asNumber(gateScale, `${p}.gateScale`),
          d: net(d['d'], `${p}.d`),
          g: net(d['g'], `${p}.g`),
          s: net(d['s'], `${p}.s`),
        };
      }
      return checkpointFail(`${p}.kind`, '"bjt" or "mosfet"');
    }),
    reactive: asArray(o['reactive'], 'circuit.reactive').map((v, i) => asNumber(v, `circuit.reactive[${i}]`)),
    regions: asArray(o['regions'], 'circuit.regions').map((v, i) => asBoolean(v, `circuit.regions[${i}]`)),
    deviceRegions: asArray(o['deviceRegions'], 'circuit.deviceRegions').map((v, i) =>
      bjtRegion(v, `circuit.deviceRegions[${i}]`),
    ),
    devicePoints: asArray(o['devicePoints'], 'circuit.devicePoints').map((v, i) => {
      const pt = asObject(v, `circuit.devicePoints[${i}]`);
      return {
        vgs: asNumber(pt['vgs'], `circuit.devicePoints[${i}].vgs`),
        vds: asNumber(pt['vds'], `circuit.devicePoints[${i}].vds`),
      };
    }),
    segments: asArray(o['segments'], 'circuit.segments').map((v, i) => {
      const s = asObject(v, `circuit.segments[${i}]`);
      const p = `circuit.segments[${i}]`;
      return {
        owner: asNumber(s['owner'], `${p}.owner`),
        g: asNumber(s['g'], `${p}.g`),
        i: asNumber(s['i'], `${p}.i`),
        src: asNumber(s['src'], `${p}.src`),
        d: asNumber(s['d'], `${p}.d`),
        dev: asNumber(s['dev'], `${p}.dev`),
      };
    }),
  };
}

/**
 * Bitwise equality of two matrices: equal values with the same sign of zero. NaN never matches, so such
 * a matrix is always factored afresh; reusing factors stays exactly as safe as recomputing them.
 */
function sameBits(x: Float64Array, y: Float64Array): boolean {
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) {
    const a = x[i] ?? 0;
    const b = y[i] ?? 0;
    if (a !== b || (a === 0 && 1 / a !== 1 / b)) return false;
  }
  return true;
}

/**
 * Coefficients of the derivative at the end of a step of `h`: dx/dt ≈ a0·x' + a1·x + a2·x_prev.
 * Variable-step BDF2 (Gear 2: second order, L-stable, so stiff parts do not ring) when the element
 * has history; backward Euler (a2 = 0) on the first step and after a restart.
 */
function bdf(state: ReactiveState, h: number): { a0: number; a1: number; a2: number } {
  const hist = state.history;
  if (!hist || !(hist.h > 0)) return { a0: 1 / h, a1: -1 / h, a2: 0 };
  const w = h / hist.h;
  return { a0: (1 + 2 * w) / (h * (1 + w)), a1: -(1 + w) / h, a2: (w * w) / (h * (1 + w)) };
}

/**
 * Companion of a reactive branch for a step of `h` (Infinity = DC): the series resistance and source
 * voltage of its KVL row V(a) − V(b) − r·I = volts. "Instant" solves (tiny h) use backward Euler.
 */
function companion(e: Reactive, h: number): { r: number; volts: number } {
  if (!Number.isFinite(h)) return e.kind === 'C' ? { r: OPEN_OHMS, volts: 0 } : { r: e.r, volts: e.emf };
  const { a0, a1, a2 } = h < INSTANT_LIMIT_S ? { a0: 1 / h, a1: -1 / h, a2: 0 } : bdf(e.state, h);
  const prev = e.state.history?.value ?? 0;
  if (e.kind === 'C')
    // v' = (I/C − a1·v − a2·v_prev) / a0
    return { r: e.esr + 1 / (e.farads * a0), volts: -(a1 * e.state.volts + a2 * prev) / a0 };
  // V = r·I + emf + L·(a0·I + a1·I_n + a2·I_prev)
  return { r: e.r + e.henries * a0, volts: e.emf + e.henries * (a1 * e.state.amps + a2 * prev) };
}

const isBjt = (d: Bjt | Mosfet): d is Bjt => d.kind === 'bjt';

/**
 * Level-1 MOSFET in its own frame (N-channel signs; `vgs` already includes the polarity): drain
 * current and its true derivatives with respect to the frame's Vgs (gate scale included) and Vds.
 * Reverse Vds swaps drain and source.
 */
function mosfetAt(
  p: Mosfet,
  vgs: number,
  vds: number,
): { id: number; gm: number; gds: number; region: TransistorRegion } {
  if (vds < 0) {
    // Source and drain trade places: id(vgs, vds) = −f(vgs − vds, −vds).
    const r = mosfetAt(p, vgs - vds, -vds);
    return { id: -r.id, gm: -r.gm, gds: r.gm + r.gds, region: r.region };
  }
  const scale = p.gateScale ?? 1;
  const vov = scale * vgs - p.vth;
  if (vov <= 0) return { id: 0, gm: 0, gds: 0, region: 'cutoff' };
  if (vds >= vov) return { id: p.k * vov * vov, gm: 2 * p.k * vov * scale, gds: 0, region: 'saturation' };
  return {
    id: p.k * (2 * vov * vds - vds * vds),
    gm: 2 * p.k * vds * scale,
    gds: 2 * p.k * (vov - vds),
    region: 'linear',
  };
}
