export type * from './contracts.js';
export { isDamageable, isHornActuator, isWheelActuator } from './contracts.js';
export * as dmath from './dmath/index.js';
export { Prng } from './prng.js';
export { captureFields, restoreFields, stateHash, type Restorable } from './state.js';
export { buildNetlist, NetlistError, type Netlist, type NetlistInput, type Terminal } from './netlist.js';
export {
  MnaCircuit,
  GMIN,
  DIODE_OFF_CONDUCTANCE,
  MAX_DIODE_ITERATIONS,
  ZERO_SOLUTION,
} from './mna/circuit.js';
export { SingularMatrixError } from './mna/lu.js';
export {
  elementTerminalCurrents,
  currentInto,
  powerInto,
  OWNER_MCU,
  OWNER_PROBE,
  type LedgerElement,
} from './mna/ledger.js';
export { phaseAveragedPower, type PartTerminal } from './measure.js';
export { McuBus, type McuPinBinding } from './bus.js';
export { I2cRouter, SpiRouter, type BusContext } from './buses.js';
export { RegisterPort, stampPullUp, type RegisterSpace } from './registers.js';
export {
  Simulation,
  SLICE_S,
  SLICES_PER_SECOND,
  PHYS_DT_S,
  type ComponentInstance,
  type ComponentSnapshot,
  type McuAttachment,
  type SimulationOptions,
  type SimulationSnapshot,
  type SliceContext,
  type SliceObserver,
  type SubstepObserver,
} from './scheduler.js';
export { Pacer, type PacerOptions, type TickResult } from './pacer.js';
export {
  CHIP_VOLTAGE_KEYS,
  POWER_LIMIT_KEYS,
  resolveProps,
  validateManifest,
  type PropValue,
} from './manifest.js';
export {
  CD4000_FAMILY,
  HC_FAMILY,
  HC_SCHMITT,
  isUndefinedLevel,
  logicLevel,
  logicOutputOhms,
  stampPushPull,
  type LogicFamily,
} from './logic.js';
export { irReflectance, irSpotRadiusMm, sonarRange, toWorld, SPEED_OF_SOUND_M_S } from './sensors.js';
export { PlanckWorld } from './world/planck-world.js';
export { boxInertia, plateCentroid, robotMass, type PointMass, type RobotMass } from './world/mass.js';
export { floorAt, rasterizeFloor, type FloorRaster } from './world/floor.js';
export {
  DEFAULT_PHYSICS,
  type ArenaSpec,
  type ArenaZone,
  type FloorSpec,
  type FloorStroke,
  type MountSpec,
  type ObstacleSpec,
  type PhysicsParams,
  type Pose2,
  type RobotGeometry,
  type RobotSpec,
} from './world/types.js';
export {
  assembleCircuit,
  instantiateCircuit,
  type AssembledCircuit,
  type AssembledPart,
  type CircuitPartSpec,
  type CircuitSpec,
  type InstantiateOptions,
} from './circuit.js';
export { SafetyMonitor } from './safety/monitor.js';
export {
  analyzeCircuit,
  sortFindings,
  ohmmeter,
  ohmmeterInstance,
  OHMMETER_OL_OHMS,
  OHMMETER_TEST_A,
  type OhmmeterState,
} from './safety/static-analyzer.js';
export {
  finding,
  type BoardInfo,
  type Condition,
  type Finding,
  type CodeFacts,
  type CodeRef,
  type LibraryPin,
  type PinArg,
  type PinUse,
  type PinUseKind,
  type DamageRecord,
  type PendingCondition,
  type RuntimeContext,
  type RuntimeRule,
  type SafetyRule,
  type Severity,
  type StaticContext,
  type StaticProbe,
  type TransitionProbe,
  type StaticRule,
} from './safety/types.js';
export {
  isSafePattern,
  validateChallenge,
  type ChallengeSpec,
  type ConditionSpec,
  type ConstraintSpec,
  type GoalSpec,
  type ScoreTerm,
} from './challenge/spec.js';
export {
  ConditionTree,
  computeScore,
  type ChallengeMetrics,
  type NodeStatus,
  type NodeView,
  type Score,
  type ScoreLine,
  type TickState,
} from './challenge/evaluate.js';
export { ChallengeTracker, type ChallengeResult, type ChallengeTrackerOptions } from './challenge/tracker.js';
export { OpenDrainWatch, pullLow, type LineEvent } from './single-wire.js';
