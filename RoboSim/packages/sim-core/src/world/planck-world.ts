import type { Body } from 'planck';
import {
  Box,
  BroadPhase,
  Circle,
  Contact,
  Edge,
  FrictionJoint,
  Polygon,
  Shape,
  World,
  Vec2 as PVec2,
} from 'planck';
import {
  isHornActuator,
  isWheelActuator,
  type BodySnapshot,
  type ComponentModel,
  type ComponentPose,
  type HornActuator,
  type RayHit,
  type Vec2,
  type WheelActuator,
  type WorldModel,
} from '../contracts.js';
import { atan2, cos, sin } from '../dmath/index.js';
import { floorAt, rasterizeFloor, type FloorRaster } from './floor.js';
import { robotMass } from './mass.js';
import {
  DEFAULT_PHYSICS,
  type ArenaSpec,
  type MountSpec,
  type PhysicsParams,
  type RobotSpec,
} from './types.js';

declare global {
  // Read by the patched planck build (patches/planck@1.5.0.patch, ADR-021) on every trig call.
  var __robosimDmath:
    { sin(x: number): number; cos(x: number): number; atan2(y: number, x: number): number } | undefined;
}
globalThis.__robosimDmath = { sin, cos, atan2 };

const VELOCITY_ITERATIONS = 8;
const POSITION_ITERATIONS = 3;
/** Speeds below this (m/s) blend friction to zero instead of flipping sign every step. */
const FRICTION_DEADBAND_M_S = 0.01;
const FLOOR_SAMPLES = 8;
const FLOOR_SAMPLE_RADIUS = 0.7;
/**
 * planck keeps polygons and edges apart by a contact skin (Settings.polygonRadius = 2 × linearSlop =
 * 1 cm each), so two boxes would rest 2 cm apart. Polygons are inset and the perimeter moved out by the
 * skin, so bodies touch at their true outlines; ray casts add the skin back (see `raycast`).
 */
const SKIN_M = 0.01;

interface Wheel {
  readonly side: 'left' | 'right';
  readonly local: PVec2;
  readonly radius: number;
  readonly normalForce: number;
  actuator: WheelActuator | null;
}

interface Robot {
  readonly spec: RobotSpec;
  readonly body: Body;
  readonly wheels: readonly Wheel[];
  readonly caster: { readonly local: PVec2; readonly normalForce: number };
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const blend = (v: number): number => clamp(v / FRICTION_DEADBAND_M_S, -1, 1);

/**
 * ADR-027 keyframe state. In-worker memory only, by design never structured-cloned or serialised:
 * `world` is a live planck object graph (a detached clone of the original).
 */
interface PlanckWorldSnapshot {
  readonly format: 'planck-world';
  readonly version: 1;
  /** Detached clone of the world graph. Contains no functions: see {@link clonePlanckGraph}. */
  readonly world: World;
  /**
   * Shape-type pair for every contact's registry evaluator, keyed by the concrete contact in the
   * clone. `m_evaluateFcn` is scrubbed from the clone and rebound from this on restore, so the
   * snapshot carries no function-valued state (ADR-027; `stateHash`/size estimator stay valid).
   */
  readonly evaluatePairs: ReadonlyMap<Contact, readonly [string, string]>;
  readonly collisions: ReadonlyMap<string, number>;
}

/** Registry lookup for a contact's shape-pair evaluator (patched planck `Contact.getEvaluateFcn`). */
const contactRegistry = Contact as unknown as {
  getEvaluateFcn(typeA: string, typeB: string): ((...args: unknown[]) => void) | null;
};

/** The shape-type pair that characterises a contact, in registry order (`getEvaluateFcn` is symmetric). */
function shapePair(contact: Contact): readonly [string, string] {
  const type = (fixture: { getShape(): { getType(): string } }): string => fixture.getShape().getType();
  return [type(contact.getFixtureA()), type(contact.getFixtureB())];
}

/** Structural view of the planck 1.5.0 internals that a restore rebinds. Pinned by the snapshot tests. */
interface WorldInternals {
  _listeners: Record<string, unknown[]>;
  m_step_callback: unknown[];
  m_broadPhase: {
    readonly query: unknown;
    readonly queryCallback: unknown;
    m_callback: unknown;
    m_queryProxyId: unknown;
  };
  m_solver: {
    m_stack: unknown[];
    m_bodies: unknown[];
    m_contacts: unknown[];
    m_joints: unknown[];
  };
}

/**
 * Own fields scrubbed from the clone instead of copied (ADR-027):
 * - `_listeners`: event-listener closures — re-attached to the restored world (`attachListeners`).
 * - `m_evaluateFcn`: a registry collision callback; it is dropped, its shape pair recorded, and the
 *   live registry callback rebound on restore (see {@link PlanckWorldSnapshot.evaluatePairs}).
 * - `m_callback`: broad-phase pair scratch; closes over the world. The patch already drops it after
 *   each `updatePairs`, the scrub is belt and braces.
 * - `m_queryProxyId`: broad-phase pair scratch.
 * - `m_step_callback`, `m_stack`, `m_bodies`, `m_contacts`, `m_joints`: transient solver/step scratch,
 *   empty at every slice boundary and reset before each use; re-created empty on restore.
 */
const SCRUBBED_KEYS = new Set([
  '_listeners',
  'm_evaluateFcn',
  'm_callback',
  'm_queryProxyId',
  'm_step_callback',
  'm_stack',
  'm_bodies',
  'm_contacts',
  'm_joints',
]);

/**
 * Deep clone of a planck object graph: prototypes preserved, cycles and shared references intact
 * (bodies, fixtures, proxies, tree nodes, contacts, joints and the solver reference each other in
 * both directions). Shapes are immutable after construction and shared instead of copied (ADR-027).
 *
 * No function survives in the clone (ADR-027 requires function-free state, checked by `stateHash`):
 * - `Contact.m_evaluateFcn` is scrubbed. It is one of the module-level `Contact.addType` registry
 *   callbacks; the caller records the contact's shape-type pair in the snapshot and the restore
 *   resolves it again through {@link contactRegistry}, so state carries data, never code.
 * - `Pool._createFn/_allocateFn/_releaseFn/_disposeFn`: the dynamic-tree scratch-pool factories.
 *   These are object-literal methods closing over nothing (`() => []`, `new Iterator()`, clearing
 *   their argument) and the pools are transient raycast/query scratch, empty at every slice
 *   boundary. After a restore they are re-attached from the live world's own pools
 *   ({@link reattachPoolFactories}), keyed by tree-pool order, so a clone never keeps a factory.
 * Any other function-valued field means an unpatched broad-phase or upstream drift and is refused.
 */
const POOL_FACTORY_KEYS = ['_createFn', '_allocateFn', '_releaseFn', '_disposeFn'] as const;

function clonePlanckGraph<T>(root: T): T {
  const memo = new Map<object, unknown>();

  function closureError(key: string): TypeError {
    return new TypeError(
      `PlanckWorld snapshot: unexpected closure '${key}' in the world graph — is patches/planck@1.5.0.patch applied?`,
    );
  }

  function clone(value: unknown): unknown {
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'function') throw closureError('(value)');
      return value;
    }
    if (value instanceof Shape) return value;
    if (memo.has(value)) return memo.get(value);
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      memo.set(value, copy);
      for (let i = 0; i < value.length; i++) copy[i] = clone(value[i]);
      return copy;
    }
    if (ArrayBuffer.isView(value)) {
      if (value instanceof DataView) throw new TypeError('PlanckWorld snapshot: DataView in the world graph');
      const copy = (value as unknown as { slice(): unknown }).slice();
      memo.set(value, copy);
      return copy;
    }
    if (value instanceof Map) {
      const copy = new Map<unknown, unknown>();
      memo.set(value, copy);
      for (const [k, entry] of value) copy.set(clone(k), clone(entry));
      return copy;
    }
    if (value instanceof Set) {
      const copy = new Set<unknown>();
      memo.set(value, copy);
      for (const entry of value) copy.add(clone(entry));
      return copy;
    }
    const copy = Object.create(Object.getPrototypeOf(value) as object) as Record<string, unknown>;
    memo.set(value, copy);
    for (const key of Object.keys(value)) {
      if (SCRUBBED_KEYS.has(key)) continue;
      const entry = Object.getOwnPropertyDescriptor(value, key);
      if (!entry || !('value' in entry)) continue; // accessors live on prototypes, never own state
      const item = entry.value as unknown;
      if (typeof item === 'function') {
        // Only scratch-pool factories are allowed, and they are dropped (never stored in state).
        // The restore re-attaches the live world's own factory trio (see `reattachPoolFactories`).
        if (!(POOL_FACTORY_KEYS as readonly string[]).includes(key)) throw closureError(key);
        continue;
      }
      copy[key] = clone(item);
    }
    return copy;
  }

  return clone(root) as T;
}

/** The internal shape of the dynamic-tree scratch pools (planck 1.5.0; pinned by the snapshot tests). */
interface PoolInternals {
  _createFn: unknown;
  _allocateFn: unknown;
  _releaseFn: unknown;
  _disposeFn: unknown;
}

interface TreePools {
  inputPool: PoolInternals;
  stackPool: PoolInternals;
  iteratorPool: PoolInternals;
}

/**
 * Copies the four scratch-pool factories from the live world's tree to the clone's tree. The pools are
 * transient query/raycast scratch and the factories close over nothing, so borrowing the live ones is
 * behaviourally identical to fresh pools — and it keeps the clone free of function-valued state.
 */
function reattachPoolFactories(source: World, target: World): void {
  const live = (source as unknown as { m_broadPhase: { m_tree: TreePools } }).m_broadPhase.m_tree;
  const copy = (target as unknown as { m_broadPhase: { m_tree: TreePools } }).m_broadPhase.m_tree;
  for (const pool of ['inputPool', 'stackPool', 'iteratorPool'] as const) {
    for (const key of POOL_FACTORY_KEYS) copy[pool][key] = live[pool][key];
  }
}

/**
 * planck.js arena (Technical Design §5.5): top-down, zero gravity in the plane. Each drive wheel
 * pushes with F = τ / r at its mount point (capped by traction μ·N), a lateral impulse cancels
 * sideways slip up to μ·N, rolling resistance and a low-friction caster oppose motion. After every
 * step the wheel ground speed is fed back to its motor (no-slip coupling) for the back-EMF.
 */
export class PlanckWorld implements WorldModel {
  readonly floor: FloorRaster;
  /** Reassigned by `restoreState`: a fresh clone of the snapshot graph is swapped in whole (ADR-027). */
  private world: World;
  private readonly robots: Robot[] = [];
  private readonly dynamicObstacles: { readonly id: string; readonly body: Body }[] = [];
  /** New contacts between each robot and anything that is not itself (walls, obstacles, other robots). */
  private readonly collisions = new Map<string, number>();
  /** Servo horns that parts are mounted on, by component id (bound in `bind`). */
  private readonly horns = new Map<string, HornActuator>();

  constructor(
    readonly arena: ArenaSpec,
    robots: readonly RobotSpec[],
    private readonly params: PhysicsParams = DEFAULT_PHYSICS,
  ) {
    this.world = new World({ gravity: new PVec2(0, 0) });
    this.floor = rasterizeFloor(arena.floor, arena.widthM, arena.heightM);
    const ground = this.world.createBody({ type: 'static' });
    if (arena.perimeterWalls !== false) this.addPerimeter(ground);
    for (const o of arena.obstacles ?? []) this.addObstacle(o, ground);
    for (const r of robots) this.robots.push(this.addRobot(r));
    this.attachListeners();
  }

  /**
   * The contact listener closes over this instance (robots and counters), never over a particular
   * planck world, so the identical closure is valid after a restore swaps the world (ADR-027).
   */
  private attachListeners(): void {
    this.world.on('begin-contact', (contact) => {
      const a = (contact.getFixtureA().getBody().getUserData() as { id?: string } | null)?.id;
      const b = (contact.getFixtureB().getBody().getUserData() as { id?: string } | null)?.id;
      for (const r of this.robots) {
        const id = r.spec.id;
        if ((a === id) !== (b === id)) this.collisions.set(id, (this.collisions.get(id) ?? 0) + 1);
      }
    });
  }

  /**
   * ADR-027 keyframe: a detached deep clone of the whole planck object graph plus the collision
   * counters. Pure read — nothing in the live world is mutated, so capturing never changes a run.
   * Restoring clones the graph again, so one snapshot can seed any number of independent forks.
   */
  snapshotState(): unknown {
    if (typeof contactRegistry.getEvaluateFcn !== 'function') {
      throw new Error(
        'PlanckWorld snapshot requires the patched planck build (patches/planck@1.5.0.patch, ADR-027)',
      );
    }
    const world = clonePlanckGraph(this.world);
    const evaluatePairs = new Map<Contact, readonly [string, string]>();
    for (let original = this.world.getContactList(), copy = world.getContactList(); original;) {
      if (!copy) throw new Error('PlanckWorld snapshot: contact-list length differs between world and clone');
      const pair = shapePair(original);
      if (!contactRegistry.getEvaluateFcn(pair[0], pair[1])) {
        throw new Error(`PlanckWorld snapshot: no registry evaluator for the '${pair[0]}'/'${pair[1]}' pair`);
      }
      evaluatePairs.set(copy, pair);
      original = original.getNext();
      copy = copy.getNext();
    }
    if (world.getContactList() && !evaluatePairs.size) {
      throw new Error('PlanckWorld snapshot: clone holds contacts absent from the registry map');
    }
    const snapshot: PlanckWorldSnapshot = {
      format: 'planck-world',
      version: 1,
      world,
      evaluatePairs,
      collisions: new Map(this.collisions),
    };
    return snapshot;
  }

  /**
   * Swaps a fresh clone of the snapshot graph in whole (ADR-027). Must be called on an identically
   * built instance (same arena and robots, after `bind`): body references are rebound by body-list
   * order, which matches because both worlds were constructed in the same order, and the contact
   * listener is re-attached. Actuator and horn bindings of this instance are kept — they are runtime
   * couplings, not physics state. `restoreState(snapshotState())` yields a world whose continuation
   * is bit-identical to the original.
   */
  restoreState(state: unknown): void {
    const snapshot = state as Partial<PlanckWorldSnapshot> | null;
    if (
      !snapshot ||
      snapshot.format !== 'planck-world' ||
      snapshot.version !== 1 ||
      !(snapshot.world instanceof World) ||
      !(snapshot.evaluatePairs instanceof Map) ||
      !(snapshot.collisions instanceof Map)
    ) {
      throw new TypeError('PlanckWorld.restoreState: not a PlanckWorld snapshot');
    }
    // May throw on an unpatched broad-phase — before anything here is mutated.
    const world = clonePlanckGraph(snapshot.world);
    const internals = world as unknown as WorldInternals;
    const broadPhase = internals.m_broadPhase;
    // Prototype methods are the patch's signature; per-instance arrows would be own fields.
    if (
      !(broadPhase instanceof BroadPhase) ||
      Object.hasOwn(broadPhase, 'query') ||
      Object.hasOwn(broadPhase, 'queryCallback')
    ) {
      throw new Error(
        'PlanckWorld snapshot requires the patched planck build (patches/planck@1.5.0.patch, ADR-027)',
      );
    }

    // Rebind body references by body-list order (ADR-027) before swapping anything.
    const mapping = new Map<Body, Body>();
    let current = this.world.getBodyList();
    let restored = world.getBodyList();
    while (current && restored) {
      mapping.set(current, restored);
      current = current.getNext();
      restored = restored.getNext();
    }
    if (current || restored) {
      throw new Error(
        'PlanckWorld.restoreState: the snapshot does not match this scenario (body count differs)',
      );
    }
    const rebind = (id: string, body: Body): Body => {
      const target = mapping.get(body);
      if (!target) throw new Error(`PlanckWorld.restoreState: no body in the snapshot matches '${id}'`);
      const data = target.getUserData() as { id?: string } | null;
      if (data?.id !== id) {
        throw new Error(
          `PlanckWorld.restoreState: body-list order mismatch — expected '${id}', found '${data?.id}'`,
        );
      }
      return target;
    };
    const robots = this.robots.map((r) => ({ ...r, body: rebind(r.spec.id, r.body) }));
    const obstacles = this.dynamicObstacles.map((o) => ({ ...o, body: rebind(o.id, o.body) }));

    const live = this.world; // the pre-restore world, source of the scratch-pool factories
    this.robots.splice(0, this.robots.length, ...robots);
    this.dynamicObstacles.splice(0, this.dynamicObstacles.length, ...obstacles);
    this.world = world;

    // Re-create the scrubbed scratch slots and re-attach the listener closures.
    internals._listeners = {};
    internals.m_step_callback = [];
    internals.m_broadPhase.m_callback = null;
    internals.m_broadPhase.m_queryProxyId = undefined;
    internals.m_solver.m_stack = [];
    internals.m_solver.m_bodies = [];
    internals.m_solver.m_contacts = [];
    internals.m_solver.m_joints = [];
    this.collisions.clear();
    for (const [id, count] of snapshot.collisions) this.collisions.set(id, count);

    // Rebind the registry evaluator of every live contact from its recorded shape pair — a stable
    // lookup in the same module registry `Contact.create` uses, so mid-contact continuation matches.
    for (let original = snapshot.world.getContactList(), copy = world.getContactList(); original;) {
      if (!copy) throw new Error('PlanckWorld.restoreState: contact-list length differs from the snapshot');
      const pair = snapshot.evaluatePairs.get(original);
      if (!pair) throw new Error('PlanckWorld.restoreState: a contact has no recorded shape pair');
      const evaluate = contactRegistry.getEvaluateFcn(pair[0], pair[1]);
      if (!evaluate)
        throw new Error(`PlanckWorld restore: no registry evaluator for '${pair[0]}'/'${pair[1]}'`);
      (copy as unknown as { m_evaluateFcn: unknown }).m_evaluateFcn = evaluate;
      original = original.getNext();
      copy = copy.getNext();
    }
    reattachPoolFactories(live, world);
    this.attachListeners();
  }

  /** Number of contacts the robot has started with walls, obstacles or other robots so far. */
  collisionCount(robotId: string): number {
    return this.collisions.get(robotId) ?? 0;
  }

  /**
   * Whether the line runs under the robot: any black floor (luminance < 0.5) on the segment across the
   * axle midpoint, ±`toleranceMm` along the robot's lateral axis. Independent of mounted sensors.
   */
  isOnLine(robotId: string, toleranceMm = 25): boolean {
    const r = this.robots.find((x) => x.spec.id === robotId);
    if (!r) throw new Error(`Unknown robot '${robotId}'`);
    const steps = Math.max(1, Math.round(toleranceMm / 2.5));
    for (let i = -steps; i <= steps; i++) {
      const p = r.body.getWorldPoint(new PVec2(0, (i * toleranceMm) / steps / 1000));
      if (floorAt(this.floor, { x: p.x, y: p.y }) < 0.5) return true;
    }
    return false;
  }

  bind(lookup: (componentId: string) => ComponentModel | undefined): void {
    for (const robot of this.robots) {
      for (const wheel of robot.wheels) {
        const id = wheel.side === 'left' ? robot.spec.drives.left : robot.spec.drives.right;
        const model = lookup(id);
        if (!isWheelActuator(model))
          throw new Error(`Robot '${robot.spec.id}': '${id}' cannot drive a wheel`);
        wheel.actuator = model;
      }
      this.applyReflectedInertia(robot);
      for (const [id, m] of Object.entries(robot.spec.mounts)) {
        if (!m.onHorn) continue;
        const horn = lookup(m.onHorn.componentId);
        if (!isHornActuator(horn))
          throw new Error(
            `Robot '${robot.spec.id}': '${id}' is mounted on '${m.onHorn.componentId}', which has no horn`,
          );
        this.horns.set(m.onHorn.componentId, horn);
      }
    }
  }

  /** A mount in the robot frame right now (m, rad): parts on a servo horn turn with it. */
  private mountNow(m: MountSpec): { x: number; y: number; angle: number } {
    const x = m.xMm / 1000;
    const y = m.yMm / 1000;
    const angle = m.angle ?? 0;
    const horn = m.onHorn && this.horns.get(m.onHorn.componentId);
    if (!m.onHorn || !horn) return { x, y, angle };
    const a = horn.hornAngle();
    const px = m.onHorn.pivotXMm / 1000;
    const py = m.onHorn.pivotYMm / 1000;
    const c = cos(a);
    const s = sin(a);
    return {
      x: px + c * (x - px) - s * (y - py),
      y: py + s * (x - px) + c * (y - py),
      angle: angle + a,
    };
  }

  step(dt: number): void {
    for (const robot of this.robots) this.applyDrivetrain(robot, dt);
    this.world.step(dt, VELOCITY_ITERATIONS, POSITION_ITERATIONS);
    for (const robot of this.robots) {
      for (const wheel of robot.wheels) {
        const forward = robot.body.getWorldVector(new PVec2(1, 0));
        const v = robot.body.getLinearVelocityFromLocalPoint(wheel.local);
        wheel.actuator?.setShaftSpeed((v.x * forward.x + v.y * forward.y) / wheel.radius);
      }
    }
  }

  raycast(origin: Vec2, dir: Vec2, maxDist: number): RayHit | null {
    let best: RayHit | null = null;
    const p1 = new PVec2(origin.x, origin.y);
    const p2 = new PVec2(origin.x + dir.x * maxDist, origin.y + dir.y * maxDist);
    this.world.rayCast(p1, p2, (fixture, _point, normal, fraction) => {
      // Polygons and edges sit one skin inside their true outline: measure to the outline.
      const skinned = fixture.getShape().getType() !== 'circle';
      const incidence = Math.max(0.2, Math.abs(normal.x * dir.x + normal.y * dir.y));
      const distance = Math.max(0, fraction * maxDist - (skinned ? SKIN_M / incidence : 0));
      if (distance <= maxDist && (!best || distance < best.distance)) {
        const data = fixture.getBody().getUserData() as { id?: string } | null;
        const point = { x: origin.x + dir.x * distance, y: origin.y + dir.y * distance };
        best = { point, distance, bodyId: data?.id ?? 'wall' };
      }
      return 1; // keep looking: a skinned polygon just behind a circle may be nearer once corrected
    });
    return best;
  }

  sampleFloor(p: Vec2, radius: number): number {
    let sum = floorAt(this.floor, p);
    for (let k = 0; k < FLOOR_SAMPLES; k++) {
      const a = (2 * Math.PI * k) / FLOOR_SAMPLES;
      sum += floorAt(this.floor, {
        x: p.x + FLOOR_SAMPLE_RADIUS * radius * cos(a),
        y: p.y + FLOOR_SAMPLE_RADIUS * radius * sin(a),
      });
    }
    return sum / (FLOOR_SAMPLES + 1);
  }

  bodies(): readonly BodySnapshot[] {
    const snap = (id: string, body: Body): BodySnapshot => {
      const p = body.getPosition();
      return { id, position: { x: p.x, y: p.y }, angle: body.getAngle() };
    };
    return [
      ...this.robots.map((r) => snap(r.spec.id, r.body)),
      ...this.dynamicObstacles.map((o) => snap(o.id, o.body)),
    ];
  }

  componentPose(componentId: string): ComponentPose | null {
    for (const r of this.robots) {
      const spec = r.spec.mounts[componentId];
      if (!spec) continue;
      const m = this.mountNow(spec);
      const p = r.body.getWorldPoint(new PVec2(m.x, m.y));
      return {
        position: { x: p.x, y: p.y },
        angle: r.body.getAngle() + m.angle,
        heightMm: spec.heightMm,
      };
    }
    return null;
  }

  componentMotion(componentId: string): { velocity: Vec2; yawRate: number } | null {
    for (const r of this.robots) {
      const spec = r.spec.mounts[componentId];
      if (!spec) continue;
      const m = this.mountNow(spec);
      const v = r.body.getLinearVelocityFromLocalPoint(new PVec2(m.x, m.y));
      return { velocity: { x: v.x, y: v.y }, yawRate: r.body.getAngularVelocity() };
    }
    return null;
  }

  /** Robot chassis velocity in the robot frame (forward m/s, yaw rad/s) for tests and telemetry. */
  robotMotion(robotId: string): { forward: number; lateral: number; yawRate: number } {
    const r = this.robots.find((x) => x.spec.id === robotId);
    if (!r) throw new Error(`Unknown robot '${robotId}'`);
    const v = r.body.getLinearVelocityFromLocalPoint(new PVec2(0, 0));
    const f = r.body.getWorldVector(new PVec2(1, 0));
    const l = r.body.getWorldVector(new PVec2(0, 1));
    return {
      forward: v.x * f.x + v.y * f.y,
      lateral: v.x * l.x + v.y * l.y,
      yawRate: r.body.getAngularVelocity(),
    };
  }

  private applyDrivetrain(robot: Robot, dt: number): void {
    const { body } = robot;
    const { wheelFriction, wheelRollingResistance, casterFriction } = this.params;
    const forward = body.getWorldVector(new PVec2(1, 0));
    const lateral = body.getWorldVector(new PVec2(0, 1));
    for (const wheel of robot.wheels) {
      const point = body.getWorldPoint(wheel.local);
      const v = body.getLinearVelocityFromLocalPoint(wheel.local);
      const vLong = v.x * forward.x + v.y * forward.y;
      const traction = wheelFriction * wheel.normalForce;
      const drive = clamp((wheel.actuator?.shaftTorque() ?? 0) / wheel.radius, -traction, traction);
      const rolling = -wheelRollingResistance * wheel.normalForce * blend(vLong);
      body.applyForce(new PVec2(forward.x * (drive + rolling), forward.y * (drive + rolling)), point, true);

      // Lateral grip: impulse that cancels sideways slip at the contact, limited by μ·N·dt.
      const vLat = v.x * lateral.x + v.y * lateral.y;
      const r = PVec2.sub(point, body.getWorldCenter());
      const rCrossN = r.x * lateral.y - r.y * lateral.x;
      const effMass = 1 / (1 / body.getMass() + (rCrossN * rCrossN) / body.getInertia());
      const maxImpulse = wheelFriction * wheel.normalForce * dt;
      const j = clamp(-vLat * effMass, -maxImpulse, maxImpulse);
      body.applyLinearImpulse(new PVec2(lateral.x * j, lateral.y * j), point, true);
    }
    // Swivel caster: friction opposing the contact velocity in whatever direction it points.
    const cPoint = body.getWorldPoint(robot.caster.local);
    const cv = body.getLinearVelocityFromLocalPoint(robot.caster.local);
    const speed = Math.sqrt(cv.x * cv.x + cv.y * cv.y);
    if (speed > 0) {
      const f = (casterFriction * robot.caster.normalForce * blend(speed)) / speed;
      body.applyForce(new PVec2(-cv.x * f, -cv.y * f), cPoint, true);
    }
  }

  private addRobot(spec: RobotSpec): Robot {
    const g = spec.geometry;
    const body = this.world.createBody({
      type: 'dynamic',
      position: new PVec2(spec.start.x, spec.start.y),
      angle: spec.start.angle,
      bullet: true,
    });
    body.setUserData({ id: spec.id });
    body.createFixture({
      shape: new Polygon(insetConvex(g.footprint, SKIN_M).map((p) => new PVec2(p.x, p.y))),
      density: 1,
      friction: 0.3,
    });

    const mass = robotMass(g, spec.payload);
    body.setMassData({
      mass: mass.massKg,
      center: new PVec2(mass.center.x, mass.center.y),
      I: mass.inertiaKgM2,
    });

    // Static load split between the drive axle (x = 0) and the caster by the lever rule.
    const weight = mass.massKg * this.params.gravity;
    const axleShare = mass.axleShare;
    const wheels: Wheel[] = g.wheels.map((w) => ({
      side: w.side,
      local: new PVec2(w.position.x, w.position.y),
      radius: w.radiusM,
      normalForce: (weight * axleShare) / g.wheels.length,
      actuator: null,
    }));
    return {
      spec,
      body,
      wheels,
      caster: { local: new PVec2(g.caster.x, g.caster.y), normalForce: weight * (1 - axleShare) },
    };
  }

  /** Gearbox + rotor inertia behaves like extra mass J/r² at each wheel (and yaw inertia at its track). */
  private applyReflectedInertia(robot: Robot): void {
    const data = { mass: 0, center: new PVec2(0, 0), I: 0 };
    robot.body.getMassData(data);
    let mass = data.mass;
    let inertia = data.I;
    for (const w of robot.wheels) {
      const m = (w.actuator?.shaftInertia ?? 0) / (w.radius * w.radius);
      mass += m;
      inertia += m * (w.local.x * w.local.x + w.local.y * w.local.y);
    }
    robot.body.setMassData({ mass, center: data.center, I: inertia });
  }

  private addPerimeter(ground: Body): void {
    const { widthM: w, heightM: h } = this.arena;
    const s = SKIN_M;
    const corners = [new PVec2(-s, -s), new PVec2(w + s, -s), new PVec2(w + s, h + s), new PVec2(-s, h + s)];
    corners.forEach((a, i) =>
      ground.createFixture({ shape: new Edge(a, corners[(i + 1) % 4] ?? a), friction: 0.3 }),
    );
  }

  private addObstacle(
    o: ArenaSpec['obstacles'] extends readonly (infer T)[] | undefined ? T : never,
    ground: Body,
  ): void {
    const shape =
      o.shape.kind === 'box'
        ? new Box(Math.max(o.shape.widthM / 2 - SKIN_M, 1e-3), Math.max(o.shape.heightM / 2 - SKIN_M, 1e-3))
        : new Circle(o.shape.radiusM);
    const body = this.world.createBody({
      type: o.dynamic ? 'dynamic' : 'static',
      position: new PVec2(o.pose.x, o.pose.y),
      angle: o.pose.angle,
    });
    body.setUserData({ id: o.id });
    body.createFixture({ shape, density: 1, friction: 0.3 });
    if (!o.dynamic) return;
    const mass = o.massKg ?? 0.2;
    const md = { mass: 0, center: new PVec2(0, 0), I: 0 };
    body.getMassData(md);
    body.setMassData({ mass, center: md.center, I: md.I * (mass / Math.max(md.mass, 1e-9)) });
    // Top-down floor friction: a friction joint to the ground body (planck's recommended pattern).
    const maxForce = this.params.obstacleFloorFriction * mass * this.params.gravity;
    this.world.createJoint(
      new FrictionJoint({ maxForce, maxTorque: maxForce * 0.05 }, ground, body, body.getWorldCenter()),
    );
    this.dynamicObstacles.push({ id: o.id, body });
  }
}

/** Moves every edge of a convex polygon inward by `d` (vertices along their bisectors). */
function insetConvex(points: readonly { x: number; y: number }[], d: number): { x: number; y: number }[] {
  const n = points.length;
  // Signed area tells the winding, so "inward" is the right side of each edge either way.
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i] as { x: number; y: number };
    const b = points[(i + 1) % n] as { x: number; y: number };
    area += a.x * b.y - b.x * a.y;
  }
  const sign = area >= 0 ? 1 : -1;
  const normal = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const len = Math.hypot(ex, ey) || 1;
    return { x: (-ey / len) * sign, y: (ex / len) * sign };
  };
  return points.map((p, i) => {
    const prev = points[(i + n - 1) % n] as { x: number; y: number };
    const next = points[(i + 1) % n] as { x: number; y: number };
    const n1 = normal(prev, p);
    const n2 = normal(p, next);
    const k = d / (1 + n1.x * n2.x + n1.y * n2.y);
    return { x: p.x + (n1.x + n2.x) * k, y: p.y + (n1.y + n2.y) * k };
  });
}
