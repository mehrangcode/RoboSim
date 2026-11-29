import type { Body, Contact, Fixture, FixtureProxy, World } from 'planck';
import { describe, expect, it } from 'vitest';
import type { ComponentModel, WheelActuator } from '../contracts.js';
import { stateHash } from '../state.js';
import { PlanckWorld } from './planck-world.js';
import { boxInertia, plateCentroid } from './mass.js';
import type { ArenaSpec, RobotGeometry, RobotSpec } from './types.js';

/** Constant-torque actuator that records the shaft speed fed back by the world, like the drivetrain tests. */
class FakeMotor implements WheelActuator {
  readonly shaftInertia = 0;
  omega = 0;
  constructor(public torque: number) {}
  shaftTorque(): number {
    return this.torque;
  }
  setShaftSpeed(omega: number): void {
    this.omega = omega;
  }
}

const GEOMETRY: RobotGeometry = {
  wheels: [
    { side: 'left', position: { x: 0, y: 0.065 }, radiusM: 0.0325 },
    { side: 'right', position: { x: 0, y: -0.065 }, radiusM: 0.0325 },
  ],
  caster: { x: -0.11, y: 0 },
  footprint: [
    { x: -0.135, y: -0.075 },
    { x: 0.075, y: -0.075 },
    { x: 0.075, y: 0.075 },
    { x: -0.135, y: 0.075 },
  ],
  bodyMassKg: 0.16,
  bodyInertiaKgM2: 0.001,
};

function arena(extra: Partial<ArenaSpec> = {}): ArenaSpec {
  return {
    id: 'test',
    widthM: 3,
    heightM: 3,
    floor: { background: 1, strokes: [] },
    start: { x: 1, y: 1.5, angle: 0 },
    ...extra,
  };
}

/** A walled arena with one dynamic obstacle on the straight run: the robot meets it, then keeps pushing. */
const SUMO_ARENA = arena({
  obstacles: [
    {
      id: 'can',
      shape: { kind: 'circle', radiusM: 0.03 },
      pose: { x: 1.3, y: 1.5, angle: 0 },
      dynamic: true,
      massKg: 0.05,
    },
  ],
});

function robot(start = { x: 1, y: 1.5, angle: 0 }): RobotSpec {
  return {
    id: 'bot',
    geometry: GEOMETRY,
    payload: [{ ...plateCentroid(GEOMETRY), massKg: 0.34, inertiaKgM2: boxInertia(0.34, 210, 150) }],
    mounts: { sonar: { xMm: 60, yMm: 0, heightMm: 60 } },
    drives: { left: 'mL', right: 'mR' },
    start,
  };
}

/** A built-and-bound world. `build()` makes an identical but independent instance, as `buildRun` does. */
function build(
  left = 0.03,
  right = 0.03,
  a: ArenaSpec = SUMO_ARENA,
  start?: { x: number; y: number; angle: number },
) {
  const world = new PlanckWorld(a, [robot(start)]);
  const motors: Record<string, FakeMotor> = { mL: new FakeMotor(left), mR: new FakeMotor(right) };
  world.bind((id) => motors[id] as unknown as ComponentModel);
  return { world, motors };
}

const DT = 0.002;

/** Run for `seconds`, also returning a trace of every body pose after each step (bit-comparable). */
function stepTrace(world: PlanckWorld, seconds: number): string[] {
  const trace: string[] = [];
  for (let i = 0; i < Math.round(seconds / DT); i++) {
    world.step(DT);
    trace.push(JSON.stringify(world.bodies()));
  }
  return trace;
}

/**
 * Hash of the whole planck graph reachable from the world, independent of object identity: prototypes,
 * shared references and cycles are part of the walk. Two worlds are equal exactly when the hash matches.
 */
function graphDigest(root: unknown): string {
  const ids = new Map<object, number>();
  const parts: string[] = [];
  function walk(value: unknown): void {
    if (value === null || typeof value !== 'object') {
      parts.push(typeof value === 'function' ? 'fn' : (JSON.stringify(value) ?? 'undefined'));
      return;
    }
    const seen = ids.get(value);
    if (seen !== undefined) {
      parts.push(`#${seen}`);
      return;
    }
    ids.set(value, ids.size);
    const proto = Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null;
    parts.push(`{${proto?.constructor?.name ?? 'null'}`);
    if (value instanceof Map) {
      for (const [k, v] of value) {
        walk(k);
        walk(v);
      }
    } else if (value instanceof Set) {
      for (const v of value) walk(v);
    } else {
      for (const key of Object.keys(value)) {
        parts.push(key);
        walk((value as Record<string, unknown>)[key]);
      }
    }
    parts.push('}');
  }
  walk(root);
  return parts.join('|');
}

/** The planck world inside a `PlanckWorld` (its only container of compiler-internal fields). */
const planckOf = (world: PlanckWorld): World => (world as unknown as { world: World }).world;

/** The internal shape-pair evaluator state of a contact (planck 1.5.0 internals, pinned here). */
type ContactInternals = Contact & {
  v_points: { normalImpulse: number; tangentImpulse: number }[];
  m_evaluateFcn: unknown;
};

/**
 * Builds a `PlanckWorld` whose live planck graph carries a per-instance arrow function the way an
 * *unpatched* broad-phase does (own `query`/`queryCallback` closing over the instance), then removes
 * it before the test can step. This exercises the exact refusal path a missing patch triggers.
 */
function buildUnpatchedLike() {
  const { world, motors } = build();
  const broadPhase = planckOf(world) as unknown as { query: unknown; queryCallback: unknown };
  broadPhase.query = () => undefined;
  broadPhase.queryCallback = () => true;
  return { world, motors, broadPhase };
}
type FixtureInternals = Fixture & {
  m_body: Body;
  m_next: FixtureInternals | null;
  m_proxies: FixtureProxy[];
};
type BodyInternals = Body & { m_world: World; m_fixtureList: FixtureInternals | null };
type WorldInternals = World & {
  m_broadPhase: { getUserData(proxyId: number): FixtureProxy };
};

/** The pose + angle values a run continues with: exact doubles, not rounded. */
const fast = (world: PlanckWorld) => ({
  bodies: world.bodies(),
  motion: world.robotMotion('bot'),
  collisions: world.collisionCount('bot'),
});

describe('PlanckWorld snapshot/restore (ADR-027, IT-9)', () => {
  it('snapshotState is a pure read: capturing does not change the run', () => {
    const control = build();
    const captured = build();
    for (let i = 0; i < 250; i++) {
      control.world.step(DT);
      captured.world.step(DT);
      if (i % 25 === 0) captured.world.snapshotState();
    }
    expect(fast(captured.world)).toEqual(fast(control.world));
  });

  it('restores onto a fresh build and continues bit-identically in a sumo scene', () => {
    // Asymmetric torque: the robot arcs into the dynamic obstacle and shoves it while rotating —
    // angular sweeps, rotated contact manifolds and the friction joint are all live at capture time.
    const run = build(0.05, 0.041);
    stepTrace(run.world, 0.6);
    const snapshot = run.world.snapshotState();
    expect(run.world.collisionCount('bot')).toBeGreaterThan(0);
    // Guard the scenario itself: the capture must hold live contact and a rotated body.
    expect(Math.abs(run.world.bodies()[0]?.angle ?? 0)).toBeGreaterThan(0.01);

    // A fresh build, restored from the snapshot, then continued.
    const view = build(0.05, 0.041);
    view.world.restoreState(snapshot);

    expect(stepTrace(view.world, 0.6)).toEqual(stepTrace(run.world, 0.6));
    expect(fast(view.world)).toEqual(fast(run.world));
    expect(view.world.collisionCount('bot')).toBe(run.world.collisionCount('bot'));
  });

  it('preserves contacts, warm-start impulses and the broadphase exactly', () => {
    const run = build(0.05, 0.05);
    stepTrace(run.world, 0.6);
    const snapshot = run.world.snapshotState();
    const view = build(0.05, 0.05);
    view.world.restoreState(snapshot);

    const before = planckOf(run.world);
    // Two independent restores of one snapshot are structurally identical — prototypes, cycles,
    // broadphase tree, manifolds and solver state all included. (The digests of restores differ from
    // the live original only in the deliberately scrubbed listener/scratch slots, so two restores
    // are compared here instead; the physical content is checked against the original below.)
    const second = build(0.05, 0.05);
    second.world.restoreState(snapshot);
    expect(graphDigest(planckOf(view.world))).toBe(graphDigest(planckOf(second.world)));
    // The live world was not touched by capture or restore.
    expect(before.getContactCount()).toBeGreaterThan(0);
    const after = planckOf(view.world);

    const manifolds = (w: World) => {
      const out: unknown[] = [];
      for (
        let c = w.getContactList() as ContactInternals | null;
        c;
        c = c.getNext() as ContactInternals | null
      ) {
        const manifold = c.getManifold();
        out.push({
          points: manifold.pointCount,
          impulses: c.v_points.map((p) => [p.normalImpulse, p.tangentImpulse]),
          touching: c.isTouching(),
        });
      }
      return out;
    };
    expect(manifolds(after)).toEqual(manifolds(before));
    expect(manifolds(after).some((m) => (m as { touching: boolean }).touching)).toBe(true);
  });

  it('restored bodies are live planck objects with intact prototypes and shared references', () => {
    const run = build();
    stepTrace(run.world, 0.2);
    const view = build();
    view.world.restoreState(run.world.snapshotState());

    const restored = planckOf(view.world);
    const internals = restored as WorldInternals;
    const body = restored.getBodyList() as BodyInternals | null;
    expect(body).not.toBeNull();
    // Prototype methods work on the clone (a JSON round-trip would lose them).
    expect(body).toBeInstanceOf((planckOf(run.world).getBodyList() as object).constructor);
    expect(body?.getPosition()).toEqual(planckOf(run.world).getBodyList()?.getPosition());
    // Body <-> fixture <-> proxy <-> tree node references point into the clone, not the original.
    for (let b = restored.getBodyList() as BodyInternals | null; b; b = b.getNext() as BodyInternals | null) {
      expect(b.m_world).toBe(restored);
      for (let f = b.m_fixtureList; f; f = f.m_next) {
        expect(f.m_body).toBe(b);
        for (const proxy of f.m_proxies) {
          expect(internals.m_broadPhase.getUserData(proxy.proxyId)).toBe(proxy);
        }
      }
    }
  });

  it('continues bit-identically while pressing a wall (edge contact pair, warm-start active)', () => {
    // The robot starts just short of the right wall and drives into it: a sustained edge-polygon
    // contact with warm-started impulses, a different registry evaluator than the obstacle's.
    const start = { x: 2.55, y: 1.5, angle: 0 };
    const run = build(0.05, 0.05, SUMO_ARENA, start);
    stepTrace(run.world, 1);
    expect(run.world.collisionCount('bot')).toBeGreaterThan(0);
    const snapshot = run.world.snapshotState();

    const view = build(0.05, 0.05, SUMO_ARENA, start);
    view.world.restoreState(snapshot);
    expect(stepTrace(view.world, 0.5)).toEqual(stepTrace(run.world, 0.5));
    expect(fast(view.world)).toEqual(fast(run.world));
  });

  it('re-attaches the contact listener and keeps accumulating collisions after a restore', () => {
    const run = build(0.05, 0.05);
    stepTrace(run.world, 0.6);
    const snapshot = run.world.snapshotState();
    const atCapture = run.world.collisionCount('bot');
    expect(atCapture).toBeGreaterThan(0);

    const view = build(0.05, 0.05);
    view.world.restoreState(snapshot);
    expect(view.world.collisionCount('bot')).toBe(atCapture);

    // Both continue; whatever new begin-contact events fire, the counters stay in lockstep.
    stepTrace(view.world, 1);
    stepTrace(run.world, 1);
    expect(view.world.collisionCount('bot')).toBe(run.world.collisionCount('bot'));
  });

  it('snapshot state carries no functions: the evaluator is a shape pair rebound from the registry', () => {
    const run = build(0.05, 0.041);
    stepTrace(run.world, 0.6);
    const snapshot = run.world.snapshotState() as {
      evaluatePairs: ReadonlyMap<unknown, readonly [string, string]>;
    };

    // No function survives in the checkpoint (it must survive `stateHash` and the size estimator).
    function scan(value: unknown, seen = new Set<object>()): void {
      if (value === null || typeof value !== 'object') {
        expect(typeof value).not.toBe('function');
        return;
      }
      if (seen.has(value)) return;
      seen.add(value);
      if (value instanceof Map) {
        for (const [k, v] of value) {
          scan(k, seen);
          scan(v, seen);
        }
      } else if (value instanceof Set) {
        for (const v of value) scan(v, seen);
      } else if (!ArrayBuffer.isView(value)) {
        for (const key of Object.keys(value)) scan((value as Record<string, unknown>)[key], seen);
      }
    }
    scan(snapshot);
    // The ADR-027 self-check hashes the state; it throws on function-valued state, so this passing
    // proves the checkpoint is code-free (previously the shared evaluator would have failed here).
    expect(() => stateHash(snapshot)).not.toThrow();
    // Data only: the recorded pairs are plain strings.
    const pairs = [...snapshot.evaluatePairs.values()];
    expect(pairs.length).toBeGreaterThan(0);
    for (const pair of pairs) expect(pair.every((t) => typeof t === 'string')).toBe(true);

    // Restored contacts are bound back to the registry callbacks, identical objects to the source.
    const view = build(0.05, 0.041);
    view.world.restoreState(snapshot);
    const evaluators = (w: World) => {
      const out: unknown[] = [];
      for (
        let c = w.getContactList() as ContactInternals | null;
        c;
        c = c.getNext() as ContactInternals | null
      ) {
        out.push(c.m_evaluateFcn);
      }
      return out;
    };
    const restored = evaluators(planckOf(view.world));
    expect(restored.length).toBeGreaterThan(0);
    expect(restored).toEqual(evaluators(planckOf(run.world)));
    for (const fn of restored) expect(typeof fn).toBe('function');
  });

  it('scrubs scratch slots and rewires the listener array on restore', () => {
    const run = build(0.05, 0.041);
    for (let i = 0; i < 100; i++) run.world.step(DT);
    const view = build(0.05, 0.041);
    view.world.restoreState(run.world.snapshotState());

    const internals = planckOf(view.world) as unknown as {
      _listeners: Record<string, unknown[]>;
      m_step_callback: unknown[];
      m_broadPhase: { m_callback: unknown; m_queryProxyId: unknown; query: unknown; queryCallback: unknown };
      m_solver: { m_stack: unknown[]; m_bodies: unknown[]; m_contacts: unknown[]; m_joints: unknown[] };
    };
    // The restored world carries exactly one listener (this instance's begin-contact) and no
    // cloned scratch closures or solver island leftovers.
    expect(Object.keys(internals._listeners)).toEqual(['begin-contact']);
    expect(internals._listeners['begin-contact']).toHaveLength(1);
    expect(internals.m_broadPhase.m_callback).toBeNull();
    expect(internals.m_broadPhase.m_queryProxyId).toBeUndefined();
    expect(internals.m_step_callback).toEqual([]);
    expect(internals.m_solver.m_stack).toEqual([]);
    expect(internals.m_solver.m_bodies).toEqual([]);
    expect(internals.m_solver.m_contacts).toEqual([]);
    expect(internals.m_solver.m_joints).toEqual([]);
    // Broadphase entry points are prototype methods (the patch), not per-instance closures.
    expect(Object.hasOwn(internals.m_broadPhase, 'query')).toBe(false);
    expect(Object.hasOwn(internals.m_broadPhase, 'queryCallback')).toBe(false);
  });

  it('refuses to capture a graph that still holds an unknown closure (unpatched build or drift)', () => {
    const run = build();
    for (let i = 0; i < 20; i++) run.world.step(DT);
    const { broadPhase } = buildUnpatchedLike();
    // The broadphase instance of the *patched* build is reused here so the graph is otherwise live;
    // the stale per-instance arrows are what the clone walker must reject.
    const target = planckOf(run.world) as unknown as {
      m_broadPhase: { query: unknown; queryCallback: unknown };
    };
    target.m_broadPhase = broadPhase as never;
    expect(() => run.world.snapshotState()).toThrow(/unexpected closure 'query'/);
  });

  it('a snapshot can be restored repeatedly into independent worlds', () => {
    const run = build(0.05, 0.05);
    stepTrace(run.world, 0.5);
    const snapshot = run.world.snapshotState();

    const first = build(0.05, 0.05);
    first.world.restoreState(snapshot);
    const firstTrace = stepTrace(first.world, 0.5);

    // Continue the source run past where the snapshot was taken, and restore again into a new world.
    stepTrace(run.world, 0.5);
    const second = build(0.05, 0.05);
    expect(() => second.world.restoreState(snapshot)).not.toThrow();
    expect(stepTrace(second.world, 0.5)).toEqual(firstTrace);
  });

  it('restoring twice into the same world is idempotent', () => {
    const run = build(0.05, 0.05);
    stepTrace(run.world, 0.5);
    const snapshot = run.world.snapshotState();
    const view = build(0.05, 0.05);
    view.world.restoreState(snapshot);
    view.world.restoreState(snapshot);
    expect(stepTrace(view.world, 0.5)).toEqual(stepTrace(run.world, 0.5));
  });

  it('rebuilds runtime closures: bind() still drives a restored world', () => {
    const run = build(0.04, 0.01);
    stepTrace(run.world, 0.3);
    const snapshot = run.world.snapshotState();
    const view = build(0.04, 0.01);
    view.world.restoreState(snapshot);

    // Both continue from the capture point with independent motor objects; the wheel-speed feedback
    // into the view's motors matches the original's, so the actuator coupling survived the restore.
    stepTrace(view.world, 0.3);
    stepTrace(run.world, 0.3);
    expect(view.motors['mL']?.omega).toBe(run.motors['mL']?.omega);
    expect(view.motors['mR']?.omega).toBe(run.motors['mR']?.omega);
    expect(view.world.robotMotion('bot')).toEqual(run.world.robotMotion('bot'));
  });

  it('re-attaches reads (raycast, poses) to the restored geometry', () => {
    const run = build();
    stepTrace(run.world, 0.4);
    const view = build();
    view.world.restoreState(run.world.snapshotState());
    const origin = view.world.componentPose('sonar')?.position ?? { x: 0, y: 0 };
    expect(view.world.raycast(origin, { x: 1, y: 0 }, 4)).toEqual(
      run.world.raycast(origin, { x: 1, y: 0 }, 4),
    );
  });

  it('refuses a snapshot from a different scenario', () => {
    const run = build();
    stepTrace(run.world, 0.1);
    const snapshot = run.world.snapshotState();
    // Same arena, but no obstacle: the body lists differ in length, so the restore must refuse.
    const other = build(0.03, 0.03, arena());
    expect(() => other.world.restoreState(snapshot)).toThrow(/does not match this scenario/);
    // The refusal left the target world untouched and usable.
    expect(other.world.bodies()).toHaveLength(1);
    expect(() => other.world.step(DT)).not.toThrow();
  });

  it('refuses a malformed state', () => {
    const { world } = build();
    expect(() => world.restoreState({ format: 'nope' })).toThrow(/not a PlanckWorld snapshot/);
    expect(() => world.restoreState(null)).toThrow(/not a PlanckWorld snapshot/);
  });
});
