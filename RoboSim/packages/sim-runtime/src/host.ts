import { Pacer, ohmmeterInstance, type NetId } from '@robosim/sim-core';
import type { ProjectDocument } from '@robosim/shared';
import type { Level } from '@robosim/sim-core';
import { BlackBox } from './blackbox.js';
import { ENGINE_VERSION } from './engine-version.js';
import { InputLogger, type LiveInput } from './input-log.js';
import {
  KEYFRAME_QUIESCENT_RETRIES,
  KeyframeStore,
  captureKeyframe,
  keyframingSupported,
  restoreKeyframe,
  type Keyframe,
} from './keyframes.js';
import { MeasureHub, ScopeRecorder, resolvePoint } from './measure.js';
import { MAX_METER_PROBES, MAX_SCOPE_CHANNELS } from './protocol.js';
import type {
  Damage,
  FirmwarePayload,
  MeasureChannel,
  MeasureProbe,
  OhmsRefusal,
  PointRef,
  RunSource,
  Fault,
  HotFrame,
  InputLogEntry,
  MainToWorker,
  ProbeStart,
  ScenarioId,
  WorkerToMain,
} from './protocol.js';
import { MAX_PROBE_PINS, PinRecorder } from './probe.js';
import { buildRun, findingView, resolveSource, type Scenario } from './scenarios.js';
import { SharedSnapshotWriter, packSnapshot } from './snapshot-channel.js';
import { SnapshotEncoder } from './snapshot-codec.js';
import { ALL_MCU_PINS, challengeView, damageView, obstacleViews, pinViews, robotView } from './views.js';

/** Snapshots to the UI at most this often (wall ms); the simulation itself is unaffected. */
const FRAME_INTERVAL_MS = 33;
/** The power budget reaches the panel at most this often (TD §18.4); every pause sends one too. */
const ENERGY_INTERVAL_MS = 500;
/** Wall-time budget of one fast-forward chunk per tick, so `pause` and other messages get through. */
const FAST_FORWARD_CHUNK_MS = 50;
/** Slices simulated between wall-clock checks while fast-forwarding. */
const FAST_FORWARD_STEP = 100;
/** At most this many slices per tick, whatever the clock says (a stalled clock never blocks messages). */
const FAST_FORWARD_MAX_PER_TICK = 2000;

export interface SimHostOptions {
  /** Publish snapshots through a shared buffer (needs cross-origin isolation); else transfer them. */
  readonly shared?: boolean;
  /** Profiling needs a wall clock separate from an injected pacer clock. */
  readonly checkpointProfile?: {
    readonly now: () => number;
    readonly record: (captureMs: number, bytes: number, retainedBytes: number) => void;
  };
}

interface Run {
  /** What was loaded, resolved to document + firmware (built-ins keep their id). */
  readonly source: {
    readonly scenario: ScenarioId | null;
    readonly project: ProjectDocument;
    readonly firmware: FirmwarePayload;
  };
  readonly seed: number;
  readonly scenario: Scenario;
  readonly pacer: Pacer;
  readonly logger: InputLogger;
  readonly encoder: SnapshotEncoder;
  writer: SharedSnapshotWriter | null;
  /** Serial bytes not yet posted, grouped by slice and baud. */
  serialOut: { slice: number; baud: number; bytes: number[] }[];
  /** Last event payloads sent, to post only changes. */
  sentFindings: number;
  sentFaults: string;
  sentDamage: string;
  /** Logic-analyzer capture of this run, with the start message not yet posted. */
  probe: { id: number; recorder: PinRecorder; start: ProbeStart | null; until: number; done: boolean } | null;
  /** Measurement channel (ADR-026): one view-only observer for every instrument. */
  readonly measure: MeasureHub;
  /** Ohmmeter on a fresh static instance, for one (input-log length, damage) state. */
  ohmmeter: { key: string; read: (a: NetId, b: NetId) => number | null } | null;
  /** Damage post-mortem recorder (FR-SIM-16), always on. */
  readonly blackbox: BlackBox;
  /** Unpaced run to this slice before waiting paused (`load.fastForwardTo`), or null. */
  fastForward: { readonly from: number; readonly to: number } | null;
  /** In-memory checkpoints of the run (IT-9); never posted, never persisted. */
  keyframes: KeyframeStore;
  /** Slice the next keyframe capture is due at. */
  nextKeyframeDue: number;
  /** Keyframing failed or is unsupported on this run: seeks fall back to replay. */
  keyframesDisabled: boolean;
}

/** A cooperative exact seek in flight (IT-9), superseded by any newer timeline operation. */
interface SeekJob {
  readonly generation: number;
  readonly target: number;
  stage: 'build' | 'step' | 'settled';
  view: Run | null;
  keyframe: Keyframe | null;
  /** Slice the stepping started from (progress base). */
  fromSlice: number;
  readonly startWall: number;
}

/**
 * Worker-side driver (Technical Design §5.8): owns the run, paces it against wall-clock time,
 * records the input log and publishes binary snapshots plus events. DOM-free (the worker injects
 * `post` and `now`), so it also runs under Node tests.
 */
export class SimHost {
  private run: Run | null = null;
  private running = false;
  private speed = 1;
  private seq = 0;
  private lastFrameWall = -Infinity;
  private lastFrameSim = 0;
  private readonly shared: boolean;
  /** Pins the logic analyzer records; kept across resets and loads. */
  private probePins: readonly string[] | null = null;
  private captures = 0;
  /** Instrument probes per measurement channel; kept across resets and loads like `probePins`. */
  private readonly measureProbes = new Map<MeasureChannel, readonly MeasureProbe[]>();
  /** Subscription counter: a `measures` message names the subscription it answers. */
  private measureSession = 0;
  /** Scope fine mode (TD §18.3); kept across resets and loads like the probes. */
  private scopeFine = false;
  /** Power budget recording requested by the UI; kept across resets and loads. */
  private energyOn = false;
  /** Loads so far: an `energy` message names the run it reports. */
  private loadSession = 0;
  private lastEnergyWall = -Infinity;
  /** IT-9 timeline state: the parked live run is `this.run`; the view (if any) is `this.seek?.view`. */
  private seek: SeekJob | null = null;
  /** Generation of the current view; stale frames and answers from older generations are dropped. */
  private viewGeneration = 0;
  /** Generation counter; every accepted seek bumps it. */
  private seekCounter = 0;
  /** Ohmmeter of the document last measured without a run. */
  private staticOhms: {
    key: string;
    scenario: Scenario;
    read: (a: NetId, b: NetId) => number | null;
  } | null = null;

  constructor(
    private readonly post: (msg: WorkerToMain, transfer?: ArrayBuffer[]) => void,
    private readonly now: () => number,
    private readonly options: SimHostOptions = {},
  ) {
    this.shared = options.shared ?? false;
  }

  handle(msg: MainToWorker): void {
    this.guard(() => {
      switch (msg.type) {
        case 'load':
          this.load(
            'scenario' in msg
              ? { scenario: msg.scenario }
              : 'template' in msg
                ? { template: msg.template, files: msg.files, firmware: msg.firmware }
                : { project: msg.project, firmware: msg.firmware },
            msg.seed ?? 1,
            msg.inputLog ?? [],
            msg.fastForwardTo,
          );
          break;
        case 'control':
          this.control(msg.action);
          break;
        case 'speed':
          this.speed = msg.value;
          this.run?.pacer.setSpeed(msg.value);
          this.view()?.pacer.setSpeed(msg.value);
          break;
        case 'input':
          this.input({ kind: 'component', componentId: msg.componentId, name: msg.name, value: msg.value });
          break;
        case 'serial':
          this.input({ kind: 'serial', text: msg.text });
          break;
        case 'probe':
          this.probePins = msg.pins?.length ? msg.pins.slice(0, MAX_PROBE_PINS) : null;
          if (this.run) this.startProbe(this.run);
          if (this.view()) this.startProbe(this.view() as Run);
          this.publish(true);
          break;
        case 'measure':
          if (msg.probes?.length)
            this.measureProbes.set(
              msg.channel,
              msg.probes.slice(0, msg.channel === 'scope' ? MAX_SCOPE_CHANNELS : MAX_METER_PROBES),
            );
          else this.measureProbes.delete(msg.channel);
          this.measureSession++;
          this.run?.measure.set(msg.channel, this.measureProbes.get(msg.channel) ?? null);
          this.view()?.measure.set(msg.channel, this.measureProbes.get(msg.channel) ?? null);
          this.publish(true);
          break;
        case 'energy':
          this.energyOn = msg.on;
          this.run?.measure.setEnergy(msg.on);
          this.view()?.measure.setEnergy(msg.on);
          this.publish(true);
          break;
        case 'scopeFine':
          this.scopeFine = msg.on;
          this.run?.measure.setFine(msg.on);
          this.view()?.measure.setFine(msg.on);
          this.publish(true);
          break;
        case 'ohms': {
          // Always answered, so the meter never waits forever; a failure is also reported as `error`.
          let result: OhmsResult;
          try {
            result = msg.project
              ? this.projectOhms(msg.project, msg.red, msg.black)
              : this.ohms(msg.red, msg.black);
          } catch (e) {
            result = { ohms: null, reason: 'not-loaded' };
            this.post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
          }
          this.post({ type: 'ohms', id: msg.id, ...result });
          break;
        }
        case 'exportLog':
          if (this.run) this.post({ type: 'inputLog', log: this.exportLogOf(this.run) });
          break;
        case 'seek':
          this.seekTo(msg.slice);
          break;
        case 'seekLive':
          this.seekLive();
          break;
        case 'fork':
          this.fork();
          break;
      }
    });
  }

  /** The active run: the exact view once settled, else the parked live run. */
  private active(): Run | null {
    return this.view() ?? this.run;
  }

  private view(): Run | null {
    return this.seek?.stage === 'settled' ? this.seek.view : null;
  }

  private exportLogOf(run: Run) {
    return {
      engineVersion: ENGINE_VERSION,
      ...run.source,
      seed: run.seed,
      entries: [...run.logger.entries],
      endSlice: run.scenario.circuit.sim.slice,
      ...(run.logger.forkOf ? { forkOf: run.logger.forkOf } : {}),
    };
  }

  /** Called by the worker loop (~every 16 ms). */
  tick(): void {
    this.guard(() => {
      const run = this.run;
      const seek = this.seek;
      if (seek && seek.stage !== 'settled') {
        this.seekChunk(seek);
        return;
      }
      if (run?.fastForward) {
        this.fastForwardChunk(run, run.fastForward);
        this.maybeCaptureKeyframe(run);
        return;
      }
      const active = this.active();
      if (active && this.running) {
        active.pacer.tick();
        const view = this.view();
        if (view && run && view.scenario.circuit.sim.slice >= run.scenario.circuit.sim.slice) {
          // Playback of the recorded inputs reaches the parked live end: the view stops there.
          this.running = false;
          view.pacer.pause();
          this.publish(true);
          return;
        }
        // The pacer stops on the decisive slice (stopWhen); mirror that as a paused run.
        if (!view && run?.scenario.challenge?.isDecided) {
          this.running = false;
          this.publish(true);
          return;
        }
      }
      // Keyframes capture only the live run, never a view (IT-9).
      if (run && !this.view()) this.maybeCaptureKeyframe(run);
      this.publish(false);
    });
  }

  private guard(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.running = false;
      this.run?.pacer.pause();
      this.post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  private input(input: LiveInput): void {
    if (!this.run) return;
    // Inputs are blocked while a past view is shown or being built (IT-9); the UI hides them anyway.
    if (this.seek) return;
    this.run.logger.live(input);
    if (!this.running) this.publish(true);
  }

  /** The run source a loaded run rebuilds from (reset, seek views, forks). */
  private static sourceOf(source: Run['source']): RunSource {
    return source.scenario
      ? { scenario: source.scenario }
      : { project: source.project, firmware: source.firmware };
  }

  /**
   * A full harness around a freshly built scenario: input logger (last observer), black box,
   * measurement channel with the current subscriptions, pacer, UART wiring and keyframe store.
   * `appliedCursor` is the checkpoint cursor of a seek view (IT-9): inputs before it are baked into
   * the restored state, so the logger must not re-apply them.
   */
  private harness(
    source: RunSource,
    seed: number,
    replay: readonly InputLogEntry[],
    appliedCursor = 0,
    encoder?: SnapshotEncoder,
  ): Run {
    const scenario = buildRun(source, seed);
    const logger = new InputLogger(scenario, replay, appliedCursor);
    // Instruments observe before the logger, which must stay last: replayed inputs land where live ones did.
    const blackbox = new BlackBox(scenario);
    scenario.circuit.sim.addObserver(blackbox);
    const measure = new MeasureHub(scenario);
    measure.setFine(this.scopeFine);
    measure.setEnergy(this.energyOn);
    for (const [channel, probes] of this.measureProbes) measure.set(channel, probes);
    scenario.circuit.sim.addObserver(measure);
    scenario.circuit.sim.addObserver(logger);
    const challenge = scenario.challenge;
    const pacer = new Pacer(scenario.circuit.sim, {
      now: this.now,
      speed: this.speed,
      ...(challenge ? { stopWhen: () => challenge.isDecided } : {}),
    });
    const run: Run = {
      source: resolveSource(source),
      seed,
      scenario,
      pacer,
      logger,
      // Views of one load share the live run's encoder: the dictionary is append-only, so frames of
      // either scenario decode with the same table and no dictionary is ever re-sent.
      encoder: encoder ?? new SnapshotEncoder(),
      writer: null,
      serialOut: [],
      sentFindings: 0,
      sentFaults: '[]',
      sentDamage: JSON.stringify(NO_DAMAGE),
      probe: null,
      measure,
      ohmmeter: null,
      blackbox,
      fastForward: null,
      keyframes: new KeyframeStore(),
      nextKeyframeDue: KeyframeStore.dueAfter(0),
      keyframesDisabled: false,
    };
    const uart = scenario.scene.serial ? scenario.circuit.sim.mcu?.uart(0) : undefined;
    uart?.onData((bytes) => {
      const slice = scenario.circuit.sim.slice;
      const baud = uart.baud();
      const last = run.serialOut.at(-1);
      if (last?.slice === slice && last.baud === baud) last.bytes.push(...bytes);
      else run.serialOut.push({ slice, baud, bytes: [...bytes] });
    });
    return run;
  }

  private disposeRun(run: Run): void {
    run.probe?.recorder.stop();
    run.blackbox.dispose();
  }

  private load(
    source: RunSource,
    seed: number,
    replay: readonly InputLogEntry[],
    fastForwardTo?: number,
  ): void {
    this.cancelSeek();
    if (this.run) this.disposeRun(this.run);
    this.run = null;
    this.running = false;
    this.loadSession++;
    this.lastEnergyWall = -Infinity;
    const run = this.harness(source, seed, replay);
    run.fastForward = fastForwardTo && fastForwardTo > 0 ? { from: 0, to: Math.floor(fastForwardTo) } : null;
    this.run = run;
    this.lastFrameSim = 0;
    this.post({
      type: 'loaded',
      scene: run.scenario.scene,
      seed,
      engineVersion: ENGINE_VERSION,
      replaying: replay.length,
    });
    this.startProbe(run);
    this.postTimeline(run);
    if (run.fastForward) this.post({ type: 'progress', done: 0, total: run.fastForward.to });
    this.publish(true);
  }

  /**
   * One tick of an unpaced run to `ff.to` (FR-SIM-16 replay): simulates for up to
   * {@link FAST_FORWARD_CHUNK_MS} wall ms, reports progress, and stops paused on the target slice.
   */
  private fastForwardChunk(run: Run, ff: { readonly from: number; readonly to: number }): void {
    const sim = run.scenario.circuit.sim;
    const start = this.now();
    const limit = Math.min(ff.to, sim.slice + FAST_FORWARD_MAX_PER_TICK);
    while (sim.slice < limit && this.now() - start < FAST_FORWARD_CHUNK_MS)
      sim.run(Math.min(FAST_FORWARD_STEP, limit - sim.slice));
    const done = sim.slice >= ff.to;
    if (done) run.fastForward = null;
    this.post({ type: 'progress', done: Math.min(sim.slice, ff.to) - ff.from, total: ff.to - ff.from });
    this.publish(done);
  }

  /**
   * Resistance between two points (FR-SIM-13 Ω mode). Refused while running; measured on a fresh
   * static instance with the run's present inputs and damage, never on the live simulation (ADR-026).
   */
  private ohms(red: PointRef, black: PointRef | null): OhmsResult {
    const run = this.run;
    if (!run) return { ohms: null, reason: 'not-loaded' };
    if (this.running) return { ohms: null, reason: 'running' };
    const a = resolvePoint(run.scenario, red);
    const b = black ? resolvePoint(run.scenario, black) : { net: 0 };
    if (!a || !b) return { ohms: null, reason: 'unresolved' };
    const sim = run.scenario.circuit.sim;
    const applied = run.logger.entries.filter((e) => e.slice <= sim.slice);
    const damaged = damageView(run.scenario).parts;
    const key = `${applied.length}|${damaged.join(',')}`;
    if (run.ohmmeter?.key !== key) {
      const latest = new Map<string, { componentId: string; name: string; value: number | boolean }>();
      for (const c of run.source.project.components)
        for (const [name, value] of Object.entries(c.inputs ?? {}))
          latest.set(`${c.id}\u0000${name}`, { componentId: c.id, name, value });
      for (const e of applied)
        if (e.kind === 'component')
          latest.set(`${e.componentId}\u0000${e.name}`, {
            componentId: e.componentId,
            name: e.name,
            value: e.value,
          });
      run.ohmmeter = {
        key,
        read: ohmmeterInstance(run.scenario.circuit.assembled, { inputs: [...latest.values()], damaged }),
      };
    }
    const ohms = run.ohmmeter.read(a.net, b.net);
    return ohms === null ? { ohms: null, reason: 'open' } : { ohms };
  }

  /**
   * Ω on the circuit being edited (no run needed: a meter on an unpowered board). The document is
   * loaded without firmware for its netlist only, cached until the document changes.
   */
  private projectOhms(project: ProjectDocument, red: PointRef, black: PointRef | null): OhmsResult {
    const key = JSON.stringify([project.components, project.wires]);
    if (this.staticOhms?.key !== key) {
      let scenario: Scenario;
      try {
        scenario = buildRun({ project, firmware: NO_FIRMWARE }, 1);
      } catch {
        return { ohms: null, reason: 'not-loaded' };
      }
      const inputs = project.components.flatMap((c) =>
        Object.entries(c.inputs ?? {}).map(([name, value]) => ({ componentId: c.id, name, value })),
      );
      this.staticOhms = { key, scenario, read: ohmmeterInstance(scenario.circuit.assembled, { inputs }) };
    }
    const { scenario, read } = this.staticOhms;
    const a = resolvePoint(scenario, red);
    const b = black ? resolvePoint(scenario, black) : { net: 0 };
    if (!a || !b) return { ohms: null, reason: 'unresolved' };
    const ohms = read(a.net, b.net);
    return ohms === null ? { ohms: null, reason: 'open' } : { ohms };
  }

  /** Replaces the run's capture with one of {@link probePins} from the current cycle (or none). */
  private startProbe(run: Run): void {
    run.probe?.recorder.stop();
    run.probe = null;
    const mcu = run.scenario.circuit.sim.mcu;
    const pins = this.probePins?.filter((p) => ALL_MCU_PINS.includes(p));
    if (!mcu || !pins?.length) return;
    const views = pinViews(run.scenario, pins);
    const levels = pins.map((p): Level => (views[p]?.level === 1 ? 1 : 0));
    run.probe = {
      id: ++this.captures,
      recorder: new PinRecorder(mcu, pins, levels),
      start: { pins, cycle: mcu.cycle, clockHz: mcu.clockHz, levels },
      until: -1,
      done: false,
    };
  }

  private control(action: 'run' | 'pause' | 'reset' | 'step'): void {
    const run = this.run;
    if (!run) return;
    if (action === 'reset') {
      // Reset starts a fresh live run; replaying a log is an explicit `load`.
      this.load(SimHost.sourceOf(run.source), run.seed, []);
      return;
    }
    const view = this.view();
    if (view) {
      // Past-view controls (IT-9): `run` is paced playback of the recorded inputs, capped at the
      // parked live end; playback never truncates anything — only `fork` does.
      if (action === 'run') {
        this.running = true;
        view.pacer.start();
      } else if (action === 'pause') {
        this.running = false;
        view.pacer.pause();
      } else {
        const end = run.scenario.circuit.sim.slice;
        const sim = view.scenario.circuit.sim;
        sim.run(Math.max(0, Math.min(10, end - sim.slice)));
      }
      this.publish(true);
      return;
    }
    if (this.seek) this.cancelSeek(); // a control supersedes a seek in flight
    const ff = run.fastForward;
    if (ff) {
      // Any control ends a fast-forward where it is; the run then waits paused (or runs on).
      run.fastForward = null;
      const done = run.scenario.circuit.sim.slice - ff.from;
      this.post({ type: 'progress', done, total: ff.to - ff.from, cancelled: true });
      if (action === 'pause') {
        this.publish(true);
        return;
      }
    }
    if (action === 'run') {
      this.running = true;
      run.pacer.start();
    } else if (action === 'pause') {
      this.running = false;
      run.pacer.pause();
    } else {
      run.scenario.circuit.sim.run(10);
    }
    this.publish(true);
  }

  // ---- IT-9 time travel (TD §18.9) ----

  private postTimeline(run: Run): void {
    this.post({
      type: 'timeline',
      endSlice: run.scenario.circuit.sim.slice,
      keyframes: run.keyframes.slices,
    });
  }

  /** Cancels a seek in flight or drops a settled view, posting a cancelled progress when needed. */
  private cancelSeek(): void {
    const seek = this.seek;
    if (!seek) return;
    this.seek = null;
    if (seek.stage === 'build') return; // nothing was posted for this seek yet
    const sim = (seek.view ?? this.run)?.scenario.circuit.sim;
    this.post({
      type: 'progress',
      task: 'seek',
      done: sim ? Math.max(0, sim.slice - seek.fromSlice) : 0,
      total: Math.max(1, seek.target - seek.fromSlice),
      cancelled: true,
    });
    if (seek.view) this.disposeRun(seek.view);
  }

  /**
   * Exact seek to `slice` (IT-9): parks the live run untouched and steps a separate, restored
   * scenario to the target cooperatively. The nearest keyframe at or before the target shortens the
   * re-simulation; without one (or when keyframing is unavailable) it replays from slice 0.
   */
  private seekTo(slice: number): void {
    const run = this.run;
    if (!run) return;
    if (run.fastForward) {
      // A seek supersedes a fast-forward where it is.
      const ff = run.fastForward;
      run.fastForward = null;
      this.post({
        type: 'progress',
        done: run.scenario.circuit.sim.slice - ff.from,
        total: ff.to - ff.from,
        cancelled: true,
      });
    }
    if (this.running) {
      this.running = false;
      run.pacer.pause();
    }
    const end = run.scenario.circuit.sim.slice;
    const target = Math.max(0, Math.min(Math.floor(slice), end));
    this.cancelSeek();
    if (target >= end) {
      // The end of the run is what the parked live run already shows exactly.
      run.writer = null; // a dropped view may have replaced the channel
      this.post({ type: 'live', slice: end });
      this.publish(true);
      return;
    }
    const generation = ++this.seekCounter;
    const keyframe = run.keyframesDisabled ? null : run.keyframes.atOrBefore(target);
    this.seek = {
      generation,
      target,
      stage: 'build',
      view: null,
      keyframe,
      fromSlice: 0,
      startWall: this.now(),
    };
  }

  /** Back to the parked live endpoint; instant because the live run was never touched. */
  private seekLive(): void {
    const run = this.run;
    if (!run || !this.seek) return;
    this.cancelSeek();
    run.writer = null; // re-announce the channel: a view may have replaced it
    this.post({ type: 'live', slice: run.scenario.circuit.sim.slice });
    this.publish(true);
  }

  /**
   * Resume from here: the settled view becomes the live run. The input log is truncated after the
   * viewed slice, keyframes and buffers of the discarded future go, instruments re-subscribe as on
   * `load`, and the forked run resumes pacing immediately (US-SIM-13 AC3).
   */
  private fork(): void {
    const run = this.run;
    const view = this.view();
    if (!run || !view) return;
    const forkSlice = view.scenario.circuit.sim.slice;
    const parentEndSlice = run.scenario.circuit.sim.slice;
    view.logger.truncateAfter(forkSlice, parentEndSlice);
    // The past is shared, so the live run's keyframes up to the fork stay valid for the forked run.
    view.keyframes = run.keyframes;
    view.keyframes.trimAfter(forkSlice);
    view.nextKeyframeDue = KeyframeStore.dueAfter(forkSlice);
    view.keyframesDisabled = run.keyframesDisabled;
    // Drop the backlog the view accumulated while stepping: those events already went out when the
    // original run passed these slices, and the client shows recorded history cut at the slice.
    view.serialOut = [];
    view.blackbox.drain();
    view.ohmmeter = null;
    this.disposeRun(run);
    this.startProbe(view);
    // The client cleared event state on the `live` message; force a full re-announcement.
    view.sentFindings = -1;
    view.sentFaults = '';
    view.sentDamage = '';
    view.writer = null;
    this.seek = null;
    this.run = view;
    this.post({ type: 'live', slice: forkSlice, forked: true });
    this.postTimeline(view);
    this.running = true;
    view.pacer.start();
    this.publish(true);
  }

  /** One cooperative chunk of a seek in flight: build, restore, then unpaced stepping. */
  private seekChunk(seek: SeekJob): void {
    const run = this.run;
    if (!run) {
      this.seek = null;
      return;
    }
    if (seek.stage === 'build') {
      let view: Run;
      try {
        view = this.harness(
          SimHost.sourceOf(run.source),
          run.seed,
          run.logger.entries,
          seek.keyframe?.cursor ?? 0,
          run.encoder,
        );
        if (seek.keyframe) {
          restoreKeyframe(view.scenario, seek.keyframe);
          view.logger.restoreCursor(seek.keyframe.cursor);
        }
      } catch (e) {
        if (seek.keyframe) {
          // An unsafe checkpoint: never publish it. Drop it and degrade this seek to replay.
          run.keyframes.remove(seek.keyframe);
          seek.keyframe = null;
          this.postTimeline(run);
          return;
        }
        this.seek = null;
        throw e;
      }
      seek.view = view;
      seek.stage = 'step';
      seek.fromSlice = view.scenario.circuit.sim.slice;
      if (seek.fromSlice < seek.target)
        this.post({ type: 'progress', task: 'seek', done: 0, total: seek.target - seek.fromSlice });
      return;
    }
    const view = seek.view;
    if (!view) {
      this.seek = null;
      return;
    }
    const sim = view.scenario.circuit.sim;
    const start = this.now();
    const limit = Math.min(seek.target, sim.slice + FAST_FORWARD_MAX_PER_TICK);
    while (sim.slice < limit && this.now() - start < FAST_FORWARD_CHUNK_MS)
      sim.run(Math.min(FAST_FORWARD_STEP, limit - sim.slice));
    if (sim.slice < seek.target) {
      this.post({
        type: 'progress',
        task: 'seek',
        done: sim.slice - seek.fromSlice,
        total: seek.target - seek.fromSlice,
      });
      this.publish(false);
      return;
    }
    // Arrived: the view becomes the active scenario and the exact frame goes out.
    seek.stage = 'settled';
    this.viewGeneration = seek.generation;
    const ms = this.now() - seek.startWall;
    const via = seek.keyframe ? 'keyframe' : 'replay';
    this.post({ type: 'seeked', slice: seek.target, exact: true, via, ms, generation: seek.generation });
    this.publish(true);
  }

  /**
   * Keyframe capture of the live run at quiescent slice boundaries (IT-9): due every interval,
   * retried while the MCU reports opaque pending work, skipped after the retry window. A failure
   * degrades the run to replay seeks; it never fails the run itself.
   */
  private maybeCaptureKeyframe(run: Run): void {
    if (run.keyframesDisabled) return;
    const sim = run.scenario.circuit.sim;
    if (sim.slice < run.nextKeyframeDue) return;
    if (!keyframingSupported(run.scenario)) {
      run.keyframesDisabled = true;
      return;
    }
    if (sim.slice - run.nextKeyframeDue >= KEYFRAME_QUIESCENT_RETRIES) {
      // Never quiescent in time: skip this period rather than capturing a non-exact state.
      run.nextKeyframeDue = KeyframeStore.dueAfter(sim.slice);
      return;
    }
    const canSnap = (sim as { canSnapshot?: () => boolean }).canSnapshot?.() ?? true;
    if (!canSnap) return;
    try {
      const profile = this.options.checkpointProfile;
      const start = profile?.now() ?? 0;
      const keyframe = captureKeyframe(run.scenario, sim.slice, run.logger.cursor);
      run.keyframes.add(keyframe);
      if (profile) profile.record(profile.now() - start, keyframe.bytes, run.keyframes.bytes);
      run.nextKeyframeDue = KeyframeStore.dueAfter(sim.slice);
      this.postTimeline(run);
    } catch {
      run.keyframesDisabled = true;
      this.postTimeline(run);
    }
  }

  private publish(force: boolean): void {
    const run = this.active();
    if (!run) return;
    const wall = this.now();
    if (!force && wall - this.lastFrameWall < FRAME_INTERVAL_MS) return;
    const viewing = this.view() === run;
    const s = run.scenario;
    const sim = s.circuit.sim;
    const snap = sim.snapshot();
    const dtWall = (wall - this.lastFrameWall) / 1000;
    const rtf =
      this.running && Number.isFinite(dtWall) && dtWall > 0 ? (snap.simTime - this.lastFrameSim) / dtWall : 0;
    this.lastFrameWall = wall;
    this.lastFrameSim = snap.simTime;

    if (viewing) {
      const findings = s.safety.findings();
      const faults = snap.faults;
      const damaged = damageView(s);
      const faultsKey = JSON.stringify(faults);
      const damageKey = JSON.stringify(damaged);
      if (
        findings.length !== run.sentFindings ||
        faultsKey !== run.sentFaults ||
        damageKey !== run.sentDamage
      ) {
        run.sentFindings = findings.length;
        run.sentFaults = faultsKey;
        run.sentDamage = damageKey;
        this.post({
          type: 'viewState',
          generation: this.viewGeneration,
          findings: findings.map(findingView),
          faults,
          damaged,
        });
      }
      // Playback never appends to the parked run's instrument histories.
      run.probe?.recorder.drain();
      for (const [, recorder] of run.measure.channels()) recorder.drain(sim);
      if (run.measure.energy?.pending) run.measure.energy.drain();
      run.serialOut = [];
      run.blackbox.drain();
    } else {
      this.postEvents(run, snap, force, wall);
    }

    const parts: Record<string, unknown> = {};
    for (const c of snap.components) if (c.state !== null) parts[c.id] = c.state;
    const hot: HotFrame = {
      seq: ++this.seq,
      simTime: snap.simTime,
      rtf,
      running: this.running,
      parts,
      pins: pinViews(s, ALL_MCU_PINS),
      ...(s.world ? { robot: robotView(s) } : {}),
      ...(s.world && s.arena?.obstacles?.some((o) => o.dynamic) ? { obstacles: obstacleViews(s) } : {}),
      ...(s.challenge ? { challenge: challengeView(s.challenge.result(), s.arena) } : {}),
      ...(viewing ? { view: this.viewGeneration } : {}),
    };
    const encoded = run.encoder.encode(hot);
    if (encoded.delta) this.post({ type: 'dict', delta: encoded.delta });
    if (this.shared) {
      if (!run.writer || encoded.count > run.writer.capacity) {
        run.writer = new SharedSnapshotWriter(Math.max(256, encoded.count * 2));
        this.post({ type: 'channel', buffer: run.writer.buffer });
      }
      run.writer.write(encoded.count, encoded.values, encoded.tags);
    } else {
      const buffer = packSnapshot(encoded.count, encoded.values, encoded.tags);
      this.post({ type: 'snapshot', buffer }, [buffer]);
    }
  }

  /** Discrete state of one frame (IT-9: never posted for a view; see `publish`). */
  private postEvents(
    run: Run,
    snap: ReturnType<Run['scenario']['circuit']['sim']['snapshot']>,
    force: boolean,
    wall: number,
  ): void {
    const s = run.scenario;
    const sim = s.circuit.sim;
    // Events first: the UI merges them into the frame built from the snapshot that follows.
    const probe = run.probe;
    const until = sim.mcu?.cycle ?? 0;
    if (probe && !probe.done && (probe.start || until !== probe.until || probe.recorder.isFull)) {
      const data = probe.recorder.drain();
      const full = probe.recorder.isFull;
      probe.done = full;
      probe.until = until;
      this.post(
        {
          type: 'edges',
          capture: probe.id,
          ...(probe.start ? { start: probe.start } : {}),
          data,
          until,
          ...(full ? { full: true as const } : {}),
        },
        [data.buffer as ArrayBuffer],
      );
      probe.start = null;
    }
    for (const [channel, recorder] of run.measure.channels()) {
      if (recorder.pending === 0 && !force) continue;
      const { fromSlice, slices, data, pwm } = recorder.drain(sim);
      this.post(
        {
          type: 'measures',
          channel,
          session: this.measureSession,
          fromSlice,
          slices,
          data,
          ...(recorder.unresolved.length ? { unresolved: recorder.unresolved } : {}),
          ...(pwm ? { pwm } : {}),
        },
        pwm ? [data.buffer as ArrayBuffer, pwm.buffer as ArrayBuffer] : [data.buffer as ArrayBuffer],
      );
      const fine = recorder instanceof ScopeRecorder ? recorder.drainFine(sim) : null;
      if (fine)
        this.post(
          { type: 'scopeFine', session: this.measureSession, reactive: fine.reactive, data: fine.data },
          [fine.data.buffer as ArrayBuffer],
        );
    }
    const energy = run.measure.energy;
    if (energy?.pending && (force || wall - this.lastEnergyWall >= ENERGY_INTERVAL_MS)) {
      this.lastEnergyWall = wall;
      const report = energy.drain();
      this.post({ type: 'energy', session: this.loadSession, ...report }, [
        report.buckets.buffer as ArrayBuffer,
      ]);
    }
    if (run.serialOut.length) {
      const chunks = run.serialOut.map((c) => ({
        slice: c.slice,
        baud: c.baud,
        bytes: Uint8Array.from(c.bytes),
      }));
      run.serialOut = [];
      this.post(
        { type: 'serial', chunks },
        chunks.map((c) => c.bytes.buffer),
      );
    }
    const findings = s.safety.findings();
    if (findings.length !== run.sentFindings) {
      run.sentFindings = findings.length;
      this.post({ type: 'findings', findings: findings.map(findingView) });
    }
    const faults: Fault[] = snap.faults.map((f) => ({ code: f.code, componentId: f.componentId }));
    const faultsKey = JSON.stringify(faults);
    if (faultsKey !== run.sentFaults) {
      run.sentFaults = faultsKey;
      this.post({ type: 'faults', faults });
    }
    // Post-mortems go before the `damaged` event of the same frame (TD §18.8).
    for (const pm of run.blackbox.drain())
      this.post(
        { type: 'postmortem', ...pm },
        pm.series.flatMap((x) =>
          x.peak
            ? [x.data.buffer as ArrayBuffer, x.peak.buffer as ArrayBuffer]
            : [x.data.buffer as ArrayBuffer],
        ),
      );
    const damaged = damageView(s);
    const damageKey = JSON.stringify(damaged);
    if (damageKey !== run.sentDamage) {
      run.sentDamage = damageKey;
      this.post({ type: 'damaged', damaged });
    }
  }
}

const NO_DAMAGE: Damage = { parts: [], pins: [] };
/** An empty program: the ohmmeter needs the netlist only (MCU pins are high-Z anyway). */
const NO_FIRMWARE: FirmwarePayload = { format: 'ihex', text: ':00000001FF\n', sha256: '' };

type OhmsResult = { ohms: number | null; reason?: OhmsRefusal };
