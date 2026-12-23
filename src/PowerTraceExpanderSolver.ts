import { BaseSolver } from "@tscircuit/solver-utils";
import type { GraphicsObject } from "graphics-debug";
import { ConnectionNameResolver } from "./ConnectionNameResolver";
import {
  clamp,
  distance,
  getDirectionIndependentTraceClearanceSegments,
  splitUnderWidthWireSegments,
  WIDTH_EPSILON,
} from "./geometry";
import {
  getNominalTraceWidth,
  getRequestedTraceWidth,
} from "./getNominalTraceWidth";
import { LayerAwareGridRouteSolver } from "./LayerAwareGridRouteSolver";
import { LocalTraceInflationSolver } from "./LocalTraceInflationSolver";
import { ObstacleAwareGridRouteSolver } from "./ObstacleAwareGridRouteSolver";
import { PhysicalConnectivityInvariant } from "./PhysicalConnectivityInvariant";
import { PowerTraceCleanupSolver } from "./PowerTraceCleanupSolver";
import { PowerTraceClearanceRepairSolver } from "./PowerTraceClearanceRepairSolver";
import { SpatialObstacleIndex } from "./SpatialObstacleIndex";
import type {
  GridOffset,
  GridRouteOutput,
  InflationCorridorSegment,
  LayerGridRouteOutput,
  PowerTraceExpanderInput,
  PowerTraceExpanderOptions,
  PowerTraceExpanderOutput,
  SimpleRouteConnection,
  SimplifiedPcbTrace,
  ViaRoutePoint,
  WireRoutePoint,
} from "./types";

type SolverPhase =
  | "scan-trace"
  | "evaluate-segment"
  | "try-trace-inflation"
  | "try-layer-candidate"
  | "try-grid-candidate"
  | "widen-in-place-at-search-limit"
  | "cleanup"
  | "repair-trace-clearance"
  | "complete";

type ConnectivityCheckpointPhase =
  | "expansion"
  | "cleanup"
  | "clearance-repair"
  | "final";

type RouteInterval = { startIndex: number; endIndex: number };

type LayerRouteAttempt = {
  interval: RouteInterval;
  minViaCount: number;
  maxViaCount: number;
  candidateWidths: number[];
  widthCursor: number;
  gridResolutions: number[];
  resolutionCursor: number;
  offsetCursor: number;
  startLayers: string[];
  endLayers: string[];
  startNeckWidth: number;
  endNeckWidth: number;
  softTraceIndices: number[];
};

const GRID_OFFSETS: GridOffset[] = [
  { x: 0, y: 0 },
  { x: 0.5, y: 0 },
  { x: 0, y: 0.5 },
  { x: 0.5, y: 0.5 },
];

const LAYER_GRID_VARIANTS: Array<{
  offset: GridOffset;
  strictNecking: boolean;
}> = [
  { offset: { x: 0, y: 0 }, strictNecking: true },
  { offset: { x: 0.5, y: 0.5 }, strictNecking: true },
  { offset: { x: 0, y: 0 }, strictNecking: false },
  { offset: { x: 0.5, y: 0.5 }, strictNecking: false },
];

const TOTAL_OPERATION_BUDGET = 8_000_000;
const OPERATIONS_PER_ITERATION = 64;
const FINALIZATION_ITERATION_RESERVE_FRACTION = 1 / 8;
const IN_PLACE_WIDENING_SHARE_OF_FINALIZATION_BUDGET = 1 / 8;
const CLEANUP_SHARE_OF_FINALIZATION_BUDGET = 3 / 4;
const MAX_RETAINED_FAILED_SUBSOLVERS = 16;

const uniqueDescending = (values: number[]) =>
  [...new Set(values.map((value) => Number(value.toFixed(6))))].sort(
    (a, b) => b - a,
  );

const isWire = (
  point: SimplifiedPcbTrace["route"][number] | undefined,
): point is WireRoutePoint => point?.route_type === "wire";

export class PowerTraceExpanderSolver extends BaseSolver {
  readonly inputProblem: PowerTraceExpanderInput;
  readonly options: PowerTraceExpanderOptions;
  private operationIndex = 0;
  traces: SimplifiedPcbTrace[];
  obstacleIndex: SpatialObstacleIndex;
  private readonly connectionNameResolver: ConnectionNameResolver;
  private readonly connectionByTraceId = new Map<
    string,
    SimpleRouteConnection | null
  >();
  private connectivityInvariant: PhysicalConnectivityInvariant;
  private lastConnectivitySafeTraces: SimplifiedPcbTrace[];
  private readonly traceOrder: number[];
  private readonly selectedOwnedTraceIndices: number[];
  private readonly selectedCleanupTraceIndices: number[];
  private readonly selectedViaRepairTraceIndices: number[];
  private readonly mutableBlockerTraceIndices: number[];
  private readonly immutableTraceIndices: number[];
  private readonly initialImmutableTraceSignatures = new Map<number, string>();
  private traceOrderCursor = -1;
  private inPlaceWideningOperationLimit = 0;
  private readonly maxPassCount = 4;
  private previousWidthDeficit = 0;
  passIndex = 0;
  completedPassCount = 0;
  lastNormalizedWidthDeficitGain = 0;
  readonly normalizedWidthDeficitGainByPass: number[] = [];
  plateauReached = false;

  phase: SolverPhase = "scan-trace";
  traceIndex = -1;
  routeSegmentIndex = 0;
  nominalTraceWidth = 0;
  currentIntervals: Array<{ startIndex: number; endIndex: number }> = [];
  intervalCursor = 0;
  candidateWidths: number[] = [];
  widthCursor = 0;
  gridResolutions: number[] = [];
  resolutionCursor = 0;
  offsetCursor = 0;

  keptTraceCount = 0;
  recreatedTraceCount = 0;
  expandedSegmentCount = 0;
  intermediateExpandedSegmentCount = 0;
  pathWidthUpgradeCount = 0;
  inPlaceWidthProbeCount = 0;
  reroutedSegmentCount = 0;
  unresolvedSegmentCount = 0;
  attemptedGridCount = 0;
  attemptedLayerGridCount = 0;
  attemptedInflationCount = 0;
  pushedTraceCount = 0;
  elasticPushedTraceCount = 0;
  layerReroutedTraceCount = 0;
  insertedViaCount = 0;
  neckedLayerSegmentCount = 0;
  removedViaPairCount = 0;
  removedViaCount = 0;
  simplifiedPathCount = 0;
  normalizedSegmentCount = 0;
  cleanupClearanceShoveCount = 0;
  relocatedViaCount = 0;
  unresolvedViaCount = 0;
  initialImmutableViaViolationCount = 0;
  remainingImmutableViaViolationCount = 0;
  initialImmutableViaViolationPairCount = 0;
  remainingImmutableViaViolationPairCount = 0;
  immutableTraceMutationIds: string[] = [];
  private lastSafeImmutableViaViolationSignatures = new Set<string>();
  immutableViaViolationRollbackCount = 0;
  attemptedImmutableViaViolationCount: number | null = null;
  attemptedImmutableViaViolationPairCount: number | null = null;
  immutableViaViolationRegressionIds: string[] = [];
  padClearanceRerouteCount = 0;
  unresolvedPadClearanceCount = 0;
  repairedTraceClearanceSegmentCount = 0;
  repairedPadNeckSegmentCount = 0;
  unresolvedTraceClearanceSegmentCount = 0;
  sameNetContactRejectionCount = 0;
  connectivityValidationCount = 0;
  connectivityRollbackCount = 0;
  readonly connectivityRollbackPhases: ConnectivityCheckpointPhase[] = [];
  immutableSafetyRollbackCount = 0;
  readonly immutableSafetyRollbackPhases: ConnectivityCheckpointPhase[] = [];
  connectivityRegressionEndpointIds: string[] = [];
  connectivityValidationError: string | null = null;
  connectivityRollbackMutationStats: Record<string, number> | null = null;
  immutableSafetyRollbackMutationStats: Record<string, number> | null = null;
  discardedExpansionMutationStats: Record<string, number> | null = null;
  initialPadClearanceViolationCount = 0;
  remainingPadClearanceViolationCount = 0;
  initialPadClearanceViolationCountByClearance: Record<string, number> = {};
  remainingPadClearanceViolationCountByClearance: Record<string, number> = {};
  budgetLimitedExpansion = false;
  finalAcceptanceUsed = false;
  cleanupCompleted = false;
  clearanceRepairCompleted = false;
  cleanupBestEffortAccepted = false;
  clearanceRepairBestEffortAccepted = false;
  cleanupIterationBudget = 0;
  clearanceRepairIterationBudget = 0;
  readonly expansionPushedTraceIndices = new Set<number>();
  cleanupMutatedTraceIndices: number[] = [];
  failedSubSolverCount = 0;

  private readonly inflationAttemptsBySegment = new Map<string, number>();
  private readonly layerAttemptCountByTrace = new Map<number, number>();
  private readonly layerRerouteCountByTrace = new Map<number, number>();
  private activeInflationKey: string | null = null;
  private activeInflationWidth: number | null = null;
  private layerAttempt: LayerRouteAttempt | null = null;
  private pendingLayerOutput: LayerGridRouteOutput | null = null;
  private pendingLayerPushCount = 0;
  private statsMaxIterations = 0;

  declare activeSubSolver:
    | ObstacleAwareGridRouteSolver
    | LayerAwareGridRouteSolver
    | LocalTraceInflationSolver
    | PowerTraceCleanupSolver
    | PowerTraceClearanceRepairSolver
    | null;

  constructor(
    inputProblem: PowerTraceExpanderInput,
    options: PowerTraceExpanderOptions = {},
  ) {
    super();
    this.inputProblem = structuredClone(inputProblem);
    this.options = structuredClone(options);
    this.traces = structuredClone(inputProblem.traces ?? []);
    this.connectionNameResolver = new ConnectionNameResolver(
      this.inputProblem,
      this.traces,
    );
    this.lastConnectivitySafeTraces = structuredClone(this.traces);
    this.connectivityInvariant = new PhysicalConnectivityInvariant(
      this.inputProblem,
      this.lastConnectivitySafeTraces,
    );
    const selectedConnectionNames = options.onlyConnectionNames
      ? new Set(
          this.connectionNameResolver.canonicalize([
            ...options.onlyConnectionNames,
          ]),
        )
      : null;
    const selectedTraceIndices = this.traces.flatMap((trace, traceIndex) => {
      if (!selectedConnectionNames) return [traceIndex];
      const canonicalTraceNames = this.connectionNameResolver.canonicalize(
        this.getTraceConnectionNames(trace),
      );
      return canonicalTraceNames.some((name) =>
        selectedConnectionNames.has(name),
      )
        ? [traceIndex]
        : [];
    });
    const initialPriorityByTrace = new Map(
      selectedTraceIndices.map((traceIndex) => [
        traceIndex,
        this.getInitialTracePriority(this.traces[traceIndex]!),
      ]),
    );
    // Route the largest copper deficits first. This gives long, badly necked
    // power paths first choice of the scarce wide corridors, while narrow
    // logic traces remain movable inflation candidates later in the pass.
    this.traceOrder = selectedTraceIndices.sort(
      (a, b) =>
        initialPriorityByTrace.get(b)! - initialPriorityByTrace.get(a)! ||
        a - b,
    );
    this.selectedOwnedTraceIndices = this.traceOrder.filter((traceIndex) =>
      this.findConnectionForTrace(this.traces[traceIndex]!),
    );
    // Connectivity aliases establish same-net clearance, not mutation
    // ownership. Imported child routes can share one or more board ports while
    // retaining terminals that are absent from this SRJ, so only traces with a
    // directly declared connection may be rewritten.
    this.selectedCleanupTraceIndices = [...this.selectedOwnedTraceIndices];
    this.selectedViaRepairTraceIndices = [...this.selectedOwnedTraceIndices];
    this.mutableBlockerTraceIndices = this.traces.flatMap(
      (trace, traceIndex) =>
        this.findConnectionForTrace(trace) ? [traceIndex] : [],
    );
    const mutableTraceIndexSet = new Set(this.mutableBlockerTraceIndices);
    this.immutableTraceIndices = this.traces.flatMap((trace, traceIndex) => {
      if (mutableTraceIndexSet.has(traceIndex)) return [];
      this.initialImmutableTraceSignatures.set(
        traceIndex,
        JSON.stringify(trace),
      );
      return [traceIndex];
    });
    this.previousWidthDeficit = this.calculateWidthDeficit().deficit;
    this.obstacleIndex = new SpatialObstacleIndex(
      this.inputProblem,
      this.traces,
      this.traceIndex >= 0 ? this.traceIndex : undefined,
      [],
      this.connectionNameResolver,
    );
    this.lastSafeImmutableViaViolationSignatures =
      this.getImmutableViaViolationSignatures(this.traces);
    this.initialImmutableViaViolationCount = this.countViolatingImmutableVias(
      this.lastSafeImmutableViaViolationSignatures,
    );
    this.remainingImmutableViaViolationCount =
      this.initialImmutableViaViolationCount;
    this.initialImmutableViaViolationPairCount =
      this.lastSafeImmutableViaViolationSignatures.size;
    this.remainingImmutableViaViolationPairCount =
      this.initialImmutableViaViolationPairCount;
    this.activeSubSolver = null;
    this.MAX_ITERATIONS = TOTAL_OPERATION_BUDGET / OPERATIONS_PER_ITERATION;
    this.stats = this.createStats();
  }

  override getSolverName() {
    return "PowerTraceExpanderSolver";
  }

  override _step(): void {
    const previousChild = this.activeSubSolver;
    for (
      let operationIndex = 0;
      operationIndex < OPERATIONS_PER_ITERATION;
      operationIndex++
    ) {
      this.operationIndex = operationIndex;
      this.stepOperation();
      if (this.solved || this.failed) break;
    }
    if (
      !previousChild ||
      this.activeSubSolver !== previousChild ||
      previousChild.solved ||
      previousChild.failed ||
      this.MAX_ITERATIONS !== this.statsMaxIterations
    ) {
      this.stats = this.createStats();
    }
  }

  private stepOperation(): void {
    if (this.shouldStartBudgetFinalization()) {
      this.startBudgetFinalization();
      return;
    }
    if (this.activeSubSolver) {
      this.stepActiveGridSolver();
      return;
    }

    switch (this.phase) {
      case "scan-trace":
        this.scanNextTrace();
        break;
      case "evaluate-segment":
        this.evaluateNextSegment();
        break;
      case "try-trace-inflation":
        // The active inflation solver is stepped before the phase switch.
        break;
      case "try-layer-candidate":
        this.startNextLayerCandidate();
        break;
      case "try-grid-candidate":
        this.startNextGridCandidate();
        break;
      case "widen-in-place-at-search-limit":
        this.stepInPlaceWidening();
        break;
      case "cleanup":
        // The active cleanup solver is stepped before the phase switch.
        break;
      case "repair-trace-clearance":
        // The active clearance repair solver is stepped before the phase switch.
        break;
      case "complete":
        this.acceptConnectivityCheckpoint(this.traces, "final");
        this.solved = true;
        break;
    }
  }

  private scanNextTrace() {
    this.traceOrderCursor++;
    this.routeSegmentIndex = 0;
    if (this.traceOrderCursor >= this.traceOrder.length) {
      this.finishOrStartNextPass();
      return;
    }
    this.traceIndex = this.traceOrder[this.traceOrderCursor]!;

    const trace = this.traces[this.traceIndex]!;
    if (!this.findConnectionForTrace(trace)) {
      // Preserved child-subcircuit traces are supplied as fixed routing
      // geometry but have no connection in the current board SRJ. Re-emit them
      // byte-for-byte and use them only as obstacles for board-level traces.
      this.keptTraceCount++;
      return;
    }
    this.nominalTraceWidth = this.resolveNominalTraceWidth(trace);
    if (this.traceMeetsNominalWidth(trace, this.nominalTraceWidth)) {
      this.keptTraceCount++;
      return;
    }

    // Flatbush is immutable, so rebuild once per trace that will actually be
    // mutated. Fixed and already-conforming traces need no private index.
    this.rebuildObstacleIndex();

    trace.route = splitUnderWidthWireSegments(
      trace.route,
      this.nominalTraceWidth,
    ) as SimplifiedPcbTrace["route"];
    this.recreatedTraceCount++;
    this.phase = "evaluate-segment";
  }

  private finishOrStartNextPass() {
    const { deficit, nominalArea } = this.calculateWidthDeficit();
    const deficitGain = this.previousWidthDeficit - deficit;
    this.lastNormalizedWidthDeficitGain =
      nominalArea <= WIDTH_EPSILON ? 0 : deficitGain / nominalArea;
    this.normalizedWidthDeficitGainByPass.push(
      this.lastNormalizedWidthDeficitGain,
    );
    this.plateauReached = this.lastNormalizedWidthDeficitGain < 0.001;
    this.completedPassCount = this.passIndex + 1;

    // A sub-0.1% copper-area gain is the practical plateau. This keeps the
    // production fixture to three passes while still allowing one follow-up
    // pass to exploit geometry displaced during the initial solve.
    if (
      this.passIndex + 1 < this.maxPassCount &&
      this.lastNormalizedWidthDeficitGain >= 0.001
    ) {
      this.previousWidthDeficit = deficit;
      this.passIndex++;
      this.traceOrderCursor = -1;
      this.traceIndex = -1;
      this.routeSegmentIndex = 0;
      this.inflationAttemptsBySegment.clear();
      this.phase = "scan-trace";
      return;
    }

    this.startCleanup();
  }

  private startCleanup() {
    this.acceptConnectivityCheckpoint(this.traces, "expansion");
    this.traceIndex = this.traces.length;
    this.phase = "cleanup";
    const cleanupSolver = new PowerTraceCleanupSolver({
      simpleRouteJson: this.inputProblem,
      traces: this.traces,
      traceIndices: this.selectedCleanupTraceIndices,
      viaRepairTraceIndices: this.selectedViaRepairTraceIndices,
      mutableTraceIndices: this.mutableBlockerTraceIndices,
      maxRerouteLength: 10,
      desiredPadClearance: this.options.powerTraceToPadClearance,
    });
    const availableFinalizationIterations = this.getRemainingChildStepBudget();
    const cleanupIterationBudget =
      availableFinalizationIterations === 0
        ? 0
        : Math.max(
            1,
            Math.floor(
              availableFinalizationIterations *
                CLEANUP_SHARE_OF_FINALIZATION_BUDGET,
            ),
          );
    cleanupSolver.MAX_ITERATIONS = Math.min(
      cleanupSolver.MAX_ITERATIONS,
      cleanupIterationBudget,
    );
    this.cleanupIterationBudget = cleanupSolver.MAX_ITERATIONS;
    this.activeSubSolver = cleanupSolver;
  }

  private shouldStartBudgetFinalization() {
    if (this.budgetLimitedExpansion) return false;
    if (
      this.phase === "cleanup" ||
      this.phase === "repair-trace-clearance" ||
      this.phase === "complete"
    ) {
      return false;
    }
    return this.getOperationCount() >= this.getExpansionOperationBudget();
  }

  private getExpansionOperationBudget(): number {
    const operationBudget = this.MAX_ITERATIONS * OPERATIONS_PER_ITERATION;
    const reserve = Math.min(
      Math.max(0, operationBudget - 1),
      Math.max(
        1,
        Math.floor(operationBudget * FINALIZATION_ITERATION_RESERVE_FRACTION),
      ),
    );
    return Math.max(1, operationBudget - reserve);
  }

  private getFinalizationIterationReserve(): number {
    return Math.max(
      0,
      this.MAX_ITERATIONS - this.getExpansionIterationBudget(),
    );
  }

  private getExpansionIterationBudget(): number {
    return Math.ceil(
      this.getExpansionOperationBudget() / OPERATIONS_PER_ITERATION,
    );
  }

  private startBudgetFinalization() {
    this.budgetLimitedExpansion = true;
    this.activeSubSolver = null;
    this.pendingLayerOutput = null;
    this.pendingLayerPushCount = 0;
    this.activeInflationKey = null;
    this.activeInflationWidth = null;
    this.layerAttempt = null;
    this.discardInFlightExpansion();
    // Keep most of the reserve for cleanup and final clearance repair.
    const inPlaceWideningBudget = this.options.widenInPlaceAtSearchLimit
      ? Math.floor(
          this.getRemainingChildStepBudget() *
            IN_PLACE_WIDENING_SHARE_OF_FINALIZATION_BUDGET,
        )
      : 0;
    if (inPlaceWideningBudget > 0) {
      this.inPlaceWideningOperationLimit =
        this.getOperationCount() + inPlaceWideningBudget;
      this.traceOrderCursor = -1;
      this.traceIndex = -1;
      this.phase = "widen-in-place-at-search-limit";
      return;
    }
    this.startCleanup();
  }

  private stepInPlaceWidening() {
    if (this.getOperationCount() > this.inPlaceWideningOperationLimit) {
      this.startCleanup();
      return;
    }

    const trace = this.traces[this.traceIndex];
    const segmentIndex = trace
      ? this.findNextUnderWidthSegment(
          trace,
          this.routeSegmentIndex,
          this.nominalTraceWidth,
        )
      : -1;
    if (trace && segmentIndex !== -1) {
      this.routeSegmentIndex = segmentIndex + 1;
      const start = trace.route[segmentIndex];
      const end = trace.route[segmentIndex + 1];
      if (
        isWire(start) &&
        isWire(end) &&
        distance(start, end) > WIDTH_EPSILON
      ) {
        this.tryWidenSegmentInPlace(trace, start, end);
      }
      return;
    }

    const nextTraceIndex = this.traceOrder[++this.traceOrderCursor];
    if (nextTraceIndex === undefined) {
      this.startCleanup();
      return;
    }
    const nextTrace = this.traces[nextTraceIndex]!;
    if (
      nextTrace.nominalTraceWidth === undefined ||
      nextTrace.route_thickness_mode === "interpolated" ||
      nextTrace.route.some(
        (point) =>
          isWire(point) &&
          (point.start_width !== undefined || point.end_width !== undefined),
      ) ||
      !this.findConnectionForTrace(nextTrace)
    ) {
      this.traceIndex = -1;
      return;
    }
    this.nominalTraceWidth = this.resolveNominalTraceWidth(nextTrace);
    this.traceIndex = nextTraceIndex;
    this.routeSegmentIndex = 0;
    this.rebuildObstacleIndex();
  }

  private tryWidenSegmentInPlace(
    trace: SimplifiedPcbTrace,
    start: WireRoutePoint,
    end: WireRoutePoint,
  ) {
    this.inPlaceWidthProbeCount++;
    const before = getDirectionIndependentTraceClearanceSegments(trace);
    const previousStartWidth = start.width;
    const previousEndWidth = end.width;
    start.width = Math.max(start.width, this.nominalTraceWidth);
    end.width = Math.max(end.width, this.nominalTraceWidth);
    const connectionNames = this.getTraceConnectionNames(trace);
    const blocked = getDirectionIndependentTraceClearanceSegments(trace).some(
      (segment, index) =>
        segment &&
        segment.width > before[index]!.width + WIDTH_EPSILON &&
        this.obstacleIndex.collides({
          ...segment,
          connectionNames,
          obstacleClearance: this.getDesiredPadClearance(segment.width),
        }),
    );
    if (blocked) {
      start.width = previousStartWidth;
      end.width = previousEndWidth;
    } else {
      this.expandedSegmentCount++;
    }
  }

  private discardInFlightExpansion() {
    this.discardedExpansionMutationStats =
      this.captureAndResetExpansionMutationStats();
    this.restoreLastConnectivitySafeTraces();
  }

  private rollbackConnectivityRegressedExpansion() {
    this.connectivityRollbackMutationStats =
      this.captureAndResetExpansionMutationStats();
    this.restoreLastConnectivitySafeTraces();
  }

  private rollbackImmutableUnsafeExpansion() {
    this.immutableSafetyRollbackMutationStats =
      this.captureAndResetExpansionMutationStats();
    this.restoreLastConnectivitySafeTraces();
  }

  private captureAndResetExpansionMutationStats() {
    const mutationStats = {
      recreatedTraceCount: this.recreatedTraceCount,
      expandedSegmentCount: this.expandedSegmentCount,
      intermediateExpandedSegmentCount: this.intermediateExpandedSegmentCount,
      pathWidthUpgradeCount: this.pathWidthUpgradeCount,
      reroutedSegmentCount: this.reroutedSegmentCount,
      pushedTraceCount: this.pushedTraceCount,
      elasticPushedTraceCount: this.elasticPushedTraceCount,
      layerReroutedTraceCount: this.layerReroutedTraceCount,
      insertedViaCount: this.insertedViaCount,
      neckedLayerSegmentCount: this.neckedLayerSegmentCount,
    };
    this.recreatedTraceCount = 0;
    this.expandedSegmentCount = 0;
    this.intermediateExpandedSegmentCount = 0;
    this.pathWidthUpgradeCount = 0;
    this.reroutedSegmentCount = 0;
    this.pushedTraceCount = 0;
    this.elasticPushedTraceCount = 0;
    this.layerReroutedTraceCount = 0;
    this.insertedViaCount = 0;
    this.neckedLayerSegmentCount = 0;
    this.expansionPushedTraceIndices.clear();
    return mutationStats;
  }

  private restoreLastConnectivitySafeTraces() {
    this.traces = structuredClone(this.lastConnectivitySafeTraces);
    this.rebuildObstacleIndex();
  }

  private getOperationCount(): number {
    if (this.iterations === 0) return 0;
    return (
      (this.iterations - 1) * OPERATIONS_PER_ITERATION + this.operationIndex + 1
    );
  }

  private getRemainingChildStepBudget(): number {
    // Reserve one operation for the final transition to solved.
    return Math.max(
      0,
      this.MAX_ITERATIONS * OPERATIONS_PER_ITERATION -
        this.getOperationCount() -
        1,
    );
  }

  private calculateWidthDeficit() {
    let deficit = 0;
    let nominalArea = 0;
    for (const traceIndex of this.traceOrder) {
      const trace = this.traces[traceIndex]!;
      if (!this.findConnectionForTrace(trace)) continue;
      const nominalWidth = this.resolveNominalTraceWidth(trace);
      for (let index = 0; index < trace.route.length - 1; index++) {
        const start = trace.route[index];
        const end = trace.route[index + 1];
        if (!isWire(start) || !isWire(end) || start.layer !== end.layer)
          continue;
        const segmentLength = distance(start, end);
        // Circuit JSON assigns a wire segment the width of its first point.
        const segmentWidth = start.width;
        nominalArea += segmentLength * nominalWidth;
        deficit += segmentLength * Math.max(0, nominalWidth - segmentWidth);
      }
    }
    return { deficit, nominalArea };
  }

  private getInitialTracePriority(trace: SimplifiedPcbTrace) {
    const nominalWidth = this.resolveNominalTraceWidth(trace);
    let deficitArea = 0;
    for (let index = 0; index < trace.route.length - 1; index++) {
      const start = trace.route[index];
      const end = trace.route[index + 1];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) continue;
      deficitArea +=
        distance(start, end) *
        Math.max(0, nominalWidth - Math.min(start.width, end.width));
    }
    return nominalWidth * deficitArea;
  }

  private evaluateNextSegment() {
    const trace = this.traces[this.traceIndex];
    if (!trace) {
      this.phase = "scan-trace";
      return;
    }

    const segmentIndex = this.findNextUnderWidthSegment(
      trace,
      this.routeSegmentIndex,
      this.nominalTraceWidth,
    );
    if (segmentIndex === -1) {
      this.phase = "scan-trace";
      return;
    }
    this.routeSegmentIndex = segmentIndex;
    const start = trace.route[segmentIndex]!;
    const end = trace.route[segmentIndex + 1]!;
    if (!isWire(start) || !isWire(end)) {
      this.routeSegmentIndex++;
      return;
    }

    const connectionNames = this.getTraceConnectionNames(trace);
    const currentWidth = Math.min(start.width, end.width);
    const bestInPlaceWidth = this.findMaximumSafeInPlaceWidth(
      trace,
      segmentIndex,
      connectionNames,
    );

    if (bestInPlaceWidth > currentWidth + WIDTH_EPSILON) {
      start.width = Math.max(start.width, bestInPlaceWidth);
      end.width = Math.max(end.width, bestInPlaceWidth);
      if (bestInPlaceWidth >= this.nominalTraceWidth - WIDTH_EPSILON) {
        this.expandedSegmentCount++;
        this.routeSegmentIndex++;
        return;
      }
      this.intermediateExpandedSegmentCount++;
    }

    if (this.startTraceInflation(trace, segmentIndex)) return;

    if (this.prepareLayerRouteAttempt(trace, segmentIndex)) return;

    this.prepareRegularGridCandidates(trace, segmentIndex);
  }

  private prepareRegularGridCandidates(
    trace: SimplifiedPcbTrace,
    segmentIndex: number,
  ) {
    this.currentIntervals = this.getExponentialIntervalCandidates(
      trace,
      segmentIndex,
      this.nominalTraceWidth,
    );
    this.intervalCursor = 0;
    this.candidateWidths = this.getCandidateWidths(this.nominalTraceWidth);
    this.widthCursor = 0;
    this.gridResolutions = [];
    this.resolutionCursor = 0;
    this.offsetCursor = 0;
    if (this.currentIntervals.length === 0) {
      this.unresolvedSegmentCount++;
      this.routeSegmentIndex++;
      return;
    }
    this.phase = "try-grid-candidate";
  }

  private prepareLayerRouteAttempt(
    trace: SimplifiedPcbTrace,
    segmentIndex: number,
  ) {
    if (this.nominalTraceWidth < 0.5 - WIDTH_EPSILON) {
      return false;
    }
    // The layer-aware search also supports a zero-via mode. Unlike the
    // regular planar search, it can leave a constrained interval endpoint
    // through a short narrow neck and reach a nearby full-width corridor.
    const canUseVias =
      this.options.allowNewVias !== false && this.inputProblem.layerCount >= 2;
    // Planar escapes may need several bounded, 10 mm reroutes to walk a long
    // necked trace into the clear corridor, so allow one attempt per pass.
    const maximumAttemptCount = canUseVias ? 2 : this.maxPassCount;
    const priorAttemptCount =
      this.layerAttemptCountByTrace.get(this.traceIndex) ?? 0;
    const priorRerouteCount =
      this.layerRerouteCountByTrace.get(this.traceIndex) ?? 0;
    if (
      priorRerouteCount >= maximumAttemptCount ||
      priorAttemptCount >= maximumAttemptCount ||
      priorAttemptCount > this.passIndex ||
      // Do not repeat an expensive failed search. A second attempt is only
      // useful after the first layer route changed this trace's geometry.
      (priorAttemptCount > 0 && priorRerouteCount === 0)
    ) {
      return false;
    }
    const blockedStart = trace.route[segmentIndex];
    const blockedEnd = trace.route[segmentIndex + 1];
    if (
      !isWire(blockedStart) ||
      !isWire(blockedEnd) ||
      Math.min(blockedStart.width, blockedEnd.width) >=
        this.nominalTraceWidth * 0.5 - WIDTH_EPSILON
    ) {
      return false;
    }

    const interval = this.getExponentialIntervalCandidates(
      trace,
      segmentIndex,
      this.nominalTraceWidth,
    )
      .filter((candidate) =>
        this.intervalSupportsLayerRouting(trace, candidate),
      )
      .sort(
        (a, b) =>
          // First reach as far as possible beyond the choke. A longest-only
          // sort can spend the whole 10 mm budget behind the blocked segment
          // and stop before the constrained pad that actually needs escape.
          b.endIndex - a.endIndex ||
          a.startIndex - b.startIndex ||
          this.getRouteIntervalLength(trace, b.startIndex, b.endIndex) -
            this.getRouteIntervalLength(trace, a.startIndex, a.endIndex),
      )[0];
    if (!interval) return false;
    const intervalQuality = this.getRouteQuality(
      trace.route.slice(interval.startIndex, interval.endIndex + 1),
    );
    if (intervalQuality.deficitArea < this.nominalTraceWidth) return false;
    if (
      priorAttemptCount > 0 &&
      intervalQuality.deficitArea /
        Math.max(intervalQuality.length, WIDTH_EPSILON) <
        0.25
    ) {
      return false;
    }

    const start = trace.route[interval.startIndex] as WireRoutePoint;
    const end = trace.route[interval.endIndex] as WireRoutePoint;
    const connectionNames = this.getTraceConnectionNames(trace);
    const startLayers = canUseVias
      ? this.getEndpointLayers(start, connectionNames)
      : [start.layer];
    const endLayers = canUseVias
      ? this.getEndpointLayers(end, connectionNames)
      : [end.layer];
    const startNeckWidth = Math.min(
      this.nominalTraceWidth,
      Math.max(
        start.width,
        this.findMaximumSafeInPlaceWidth(
          trace,
          interval.startIndex,
          connectionNames,
        ),
      ),
    );
    const endNeckWidth = Math.min(
      this.nominalTraceWidth,
      Math.max(
        end.width,
        this.findMaximumSafeInPlaceWidth(
          trace,
          interval.endIndex - 1,
          connectionNames,
        ),
      ),
    );
    const softTraceIndices = this.getSoftTraceIndices(this.nominalTraceWidth);

    this.layerAttemptCountByTrace.set(this.traceIndex, priorAttemptCount + 1);
    this.layerAttempt = {
      interval,
      minViaCount: canUseVias ? 1 : 0,
      maxViaCount: canUseVias ? 2 : 0,
      candidateWidths: [this.nominalTraceWidth],
      widthCursor: 0,
      gridResolutions: [clamp(this.nominalTraceWidth / 4, 0.2, 0.3)],
      resolutionCursor: 0,
      offsetCursor: 0,
      startLayers,
      endLayers,
      startNeckWidth,
      endNeckWidth,
      softTraceIndices,
    };
    this.phase = "try-layer-candidate";
    return true;
  }

  private intervalSupportsLayerRouting(
    trace: SimplifiedPcbTrace,
    interval: RouteInterval,
  ) {
    if (interval.startIndex >= interval.endIndex) return false;
    for (let index = interval.startIndex; index <= interval.endIndex; index++) {
      const point = trace.route[index];
      if (!isWire(point)) return false;
    }
    const start = trace.route[interval.startIndex] as WireRoutePoint;
    const end = trace.route[interval.endIndex] as WireRoutePoint;
    return start.layer === end.layer;
  }

  private getEndpointLayers(point: WireRoutePoint, connectionNames: string[]) {
    return [
      ...new Set([
        point.layer,
        ...this.obstacleIndex.getConnectedLayersAtPoint(
          { x: point.x, y: point.y },
          connectionNames,
        ),
      ]),
    ].filter((layer) => this.obstacleIndex.boardLayers.includes(layer));
  }

  private getSoftTraceIndices(targetWidth: number) {
    const indices: number[] = [];
    for (let traceIndex = 0; traceIndex < this.traces.length; traceIndex++) {
      if (traceIndex === this.traceIndex) continue;
      const trace = this.traces[traceIndex]!;
      const connection = this.findConnectionForTrace(trace);
      if (!connection) continue;
      const width = getNominalTraceWidth(this.inputProblem, trace, connection);
      if (width < targetWidth - WIDTH_EPSILON) indices.push(traceIndex);
    }
    return indices;
  }

  private startNextLayerCandidate() {
    const attempt = this.layerAttempt;
    const trace = this.traces[this.traceIndex];
    if (!attempt || !trace) {
      this.layerAttempt = null;
      this.phase = "evaluate-segment";
      return;
    }
    if (attempt.widthCursor >= attempt.candidateWidths.length) {
      const segmentIndex = this.routeSegmentIndex;
      this.layerAttempt = null;
      this.prepareRegularGridCandidates(trace, segmentIndex);
      return;
    }
    const candidateWidth = attempt.candidateWidths[attempt.widthCursor]!;
    if (attempt.gridResolutions.length === 0) {
      attempt.gridResolutions = this.getGridResolutions(candidateWidth);
    }
    if (attempt.resolutionCursor >= attempt.gridResolutions.length) {
      attempt.widthCursor++;
      attempt.gridResolutions = [];
      attempt.resolutionCursor = 0;
      attempt.offsetCursor = 0;
      return;
    }
    if (attempt.offsetCursor >= LAYER_GRID_VARIANTS.length) {
      attempt.resolutionCursor++;
      attempt.offsetCursor = 0;
      return;
    }

    const start = trace.route[attempt.interval.startIndex];
    const end = trace.route[attempt.interval.endIndex];
    if (!isWire(start) || !isWire(end)) {
      this.layerAttempt = null;
      this.prepareRegularGridCandidates(trace, this.routeSegmentIndex);
      return;
    }
    const gridSize = attempt.gridResolutions[attempt.resolutionCursor]!;
    const variant = LAYER_GRID_VARIANTS[attempt.offsetCursor]!;
    const normalizedOffset = variant.offset;
    const balancedNeckWidth = Math.min(
      attempt.startNeckWidth,
      attempt.endNeckWidth,
    );
    const viaHoleDiameter =
      this.inputProblem.min_via_hole_diameter ??
      this.inputProblem.minViaHoleDiameter ??
      0.3;
    const viaDiameter = Math.max(
      viaHoleDiameter,
      this.inputProblem.min_via_pad_diameter ??
        this.inputProblem.minViaPadDiameter ??
        this.inputProblem.minViaDiameter ??
        0.6,
    );
    const startNeckWidth = Math.max(
      this.inputProblem.minTraceWidth,
      Math.min(
        variant.strictNecking ? attempt.startNeckWidth : balancedNeckWidth,
        candidateWidth,
      ),
    );
    const endNeckWidth = Math.max(
      this.inputProblem.minTraceWidth,
      Math.min(
        variant.strictNecking ? attempt.endNeckWidth : balancedNeckWidth,
        candidateWidth,
      ),
    );
    const maximumNeckLength = clamp(this.nominalTraceWidth * 3, 1.5, 3);

    if (attempt.maxViaCount > 0) {
      this.attemptedLayerGridCount++;
    } else {
      this.attemptedGridCount++;
    }
    this.activeSubSolver = new LayerAwareGridRouteSolver({
      start,
      end,
      originalStartLayer: start.layer,
      originalEndLayer: end.layer,
      startLayers: attempt.startLayers,
      endLayers: attempt.endLayers,
      layers: this.obstacleIndex.boardLayers,
      traceWidth: candidateWidth,
      startNeckWidth,
      endNeckWidth,
      maxStartNeckLength: maximumNeckLength,
      maxEndNeckLength: maximumNeckLength,
      neckPenaltyExponent: variant.strictNecking ? 2 : 1,
      viaDiameter,
      viaHoleDiameter,
      minViaCount: attempt.minViaCount,
      maxViaCount: attempt.maxViaCount,
      viaCost: Math.max(1, this.nominalTraceWidth * 2),
      gridSize,
      gridOffset: {
        x: normalizedOffset.x * gridSize,
        y: normalizedOffset.y * gridSize,
      },
      connectionNames: this.getTraceConnectionNames(trace),
      obstacleIndex: this.obstacleIndex,
      ignoreTraceIndex: this.traceIndex,
      ignoreRouteRange: {
        start: Math.max(0, attempt.interval.startIndex - 1),
        end: Math.min(trace.route.length - 1, attempt.interval.endIndex + 1),
      },
      softTraceIndices: attempt.softTraceIndices,
      fixedVias: this.getFixedViasOutsideInterval(trace, attempt.interval),
      bounds: this.inputProblem.bounds,
      obstacleClearance: this.getDesiredPadClearance(candidateWidth),
      searchPadding: Math.min(
        5,
        Math.max(2.5, distance(start, end) / 2, candidateWidth * 4),
      ),
    });
  }

  private startNextGridCandidate() {
    const trace = this.traces[this.traceIndex];
    if (!trace) {
      this.phase = "scan-trace";
      return;
    }
    if (this.widthCursor >= this.candidateWidths.length) {
      this.unresolvedSegmentCount++;
      this.routeSegmentIndex++;
      this.phase = "evaluate-segment";
      return;
    }
    if (this.intervalCursor >= this.currentIntervals.length) {
      this.widthCursor++;
      this.intervalCursor = 0;
      this.gridResolutions = [];
      this.resolutionCursor = 0;
      this.offsetCursor = 0;
      return;
    }
    const candidateWidth = this.candidateWidths[this.widthCursor]!;
    const blockedStart = trace.route[this.routeSegmentIndex];
    const blockedEnd = trace.route[this.routeSegmentIndex + 1];
    if (
      isWire(blockedStart) &&
      isWire(blockedEnd) &&
      candidateWidth <=
        Math.min(blockedStart.width, blockedEnd.width) + WIDTH_EPSILON
    ) {
      this.widthCursor = this.candidateWidths.length;
      return;
    }
    if (this.gridResolutions.length === 0) {
      this.gridResolutions = this.getGridResolutions(candidateWidth);
    }
    if (this.resolutionCursor >= this.gridResolutions.length) {
      this.intervalCursor++;
      this.resolutionCursor = 0;
      this.offsetCursor = 0;
      return;
    }
    if (this.offsetCursor >= GRID_OFFSETS.length) {
      this.resolutionCursor++;
      this.offsetCursor = 0;
      return;
    }

    const interval = this.currentIntervals[this.intervalCursor]!;
    const start = trace.route[interval.startIndex]!;
    const end = trace.route[interval.endIndex]!;
    if (!isWire(start) || !isWire(end) || start.layer !== end.layer) {
      this.intervalCursor++;
      this.resolutionCursor = 0;
      this.offsetCursor = 0;
      return;
    }
    if (
      this.endpointCollides(trace, interval, start, candidateWidth) ||
      this.endpointCollides(trace, interval, end, candidateWidth)
    ) {
      this.intervalCursor++;
      this.resolutionCursor = 0;
      this.offsetCursor = 0;
      return;
    }

    const gridSize = this.gridResolutions[this.resolutionCursor]!;
    const normalizedOffset = GRID_OFFSETS[this.offsetCursor]!;
    const gridOffset = {
      x: normalizedOffset.x * gridSize,
      y: normalizedOffset.y * gridSize,
    };
    this.attemptedGridCount++;
    this.activeSubSolver = new ObstacleAwareGridRouteSolver({
      start,
      end,
      layer: start.layer,
      traceWidth: candidateWidth,
      gridSize,
      gridOffset,
      connectionNames: this.getTraceConnectionNames(trace),
      obstacleIndex: this.obstacleIndex,
      ignoreTraceIndex: this.traceIndex,
      ignoreRouteRange: {
        start: Math.max(0, interval.startIndex - 1),
        end: Math.min(trace.route.length - 1, interval.endIndex + 1),
      },
      bounds: this.inputProblem.bounds,
      obstacleClearance: this.getDesiredPadClearance(candidateWidth),
      searchPadding: Math.min(
        5,
        Math.max(1.5, distance(start, end) / 2, candidateWidth * 3),
      ),
    });
  }

  private endpointCollides(
    trace: SimplifiedPcbTrace,
    interval: { startIndex: number; endIndex: number },
    point: WireRoutePoint,
    width: number,
  ) {
    return this.obstacleIndex.collides({
      start: point,
      end: point,
      layer: point.layer,
      width,
      connectionNames: this.getTraceConnectionNames(trace),
      ignoreTraceIndex: this.traceIndex,
      ignoreRouteRange: {
        start: Math.max(0, interval.startIndex - 1),
        end: Math.min(trace.route.length - 1, interval.endIndex + 1),
      },
      obstacleClearance: this.getDesiredPadClearance(width),
    });
  }

  private stepActiveGridSolver() {
    if (this.activeSubSolver instanceof PowerTraceClearanceRepairSolver) {
      this.stepActiveTraceClearanceRepairSolver();
      return;
    }
    if (this.activeSubSolver instanceof PowerTraceCleanupSolver) {
      this.stepActiveCleanupSolver();
      return;
    }
    if (this.activeSubSolver instanceof LocalTraceInflationSolver) {
      this.stepActiveInflationSolver();
      return;
    }
    if (this.activeSubSolver instanceof LayerAwareGridRouteSolver) {
      this.stepActiveLayerSolver();
      return;
    }
    const solver = this.activeSubSolver!;
    solver.step();
    if (!solver.solved && !solver.failed) return;

    if (solver.solved) {
      const output = solver.getOutput();
      if (output) {
        const collides =
          this.gridRouteReplacementCollides(output) ||
          this.gridRouteBoundaryCollides(output);
        if (!collides && this.gridRoutePreservesSameNetContacts(output)) {
          this.applyGridRoute(this.maximizeGridRouteWidth(output));
          this.activeSubSolver = null;
          return;
        }
        if (!collides) this.sameNetContactRejectionCount++;
      }
    }

    this.retainFailedSubSolver(solver);
    this.activeSubSolver = null;
    this.offsetCursor++;
  }

  private stepActiveCleanupSolver() {
    const solver = this.activeSubSolver as PowerTraceCleanupSolver;
    solver.step();
    if (!solver.solved && !solver.failed) return;

    if (solver.solved) {
      this.adoptCleanupOutput(solver);
      this.activeSubSolver = null;
      this.startTraceClearanceRepair();
      return;
    }

    this.retainFailedSubSolver(solver);
    this.activeSubSolver = null;
    this.startTraceClearanceRepair();
  }

  private adoptCleanupOutput(solver: PowerTraceCleanupSolver) {
    const cleanupCheckpointAccepted = this.acceptConnectivityCheckpoint(
      solver.getOutput(),
      "cleanup",
    );
    this.cleanupCompleted = !solver.budgetLimited;
    const stats = solver.stats as Record<string, unknown>;
    this.connectivityValidationError ??=
      (stats.connectivityValidationError as string | null | undefined) ?? null;
    this.connectivityValidationCount += Number(
      stats.connectivityValidationCount ?? 0,
    );
    const childConnectivityRollbackCount = Number(
      stats.connectivityRollbackCount ?? 0,
    );
    if (childConnectivityRollbackCount > 0) {
      this.connectivityRollbackCount += childConnectivityRollbackCount;
      if (!this.connectivityRollbackPhases.includes("cleanup")) {
        this.connectivityRollbackPhases.push("cleanup");
      }
      this.connectivityRegressionEndpointIds = [
        ...new Set([
          ...this.connectivityRegressionEndpointIds,
          ...((stats.connectivityRegressionEndpointIds ?? []) as string[]),
        ]),
      ];
    }
    const cleanupMutationsAccepted =
      cleanupCheckpointAccepted && childConnectivityRollbackCount === 0;
    this.cleanupBestEffortAccepted =
      solver.budgetLimited && cleanupMutationsAccepted;
    this.cleanupMutatedTraceIndices = cleanupMutationsAccepted
      ? [...((stats.mutatedTraceIndices as number[] | undefined) ?? [])]
      : [];
    this.removedViaPairCount = cleanupMutationsAccepted
      ? Number(stats.viaPairCountRemoved ?? 0)
      : 0;
    this.removedViaCount = cleanupMutationsAccepted
      ? Number(stats.viaCountRemoved ?? 0)
      : 0;
    this.simplifiedPathCount = cleanupMutationsAccepted
      ? Number(stats.simplifiedPathCount ?? 0)
      : 0;
    this.normalizedSegmentCount = cleanupMutationsAccepted
      ? Number(stats.normalizedSegmentCount ?? 0)
      : 0;
    this.cleanupClearanceShoveCount = cleanupMutationsAccepted
      ? Number(stats.committedClearanceShoveCount ?? 0)
      : 0;
    this.relocatedViaCount = cleanupMutationsAccepted
      ? Number(stats.relocatedViaCount ?? 0)
      : 0;
    this.unresolvedViaCount = Number(stats.unresolvedViaCount ?? 0);
    this.padClearanceRerouteCount = cleanupMutationsAccepted
      ? Number(stats.padClearanceRerouteCount ?? 0)
      : 0;
    this.unresolvedPadClearanceCount = Number(
      stats.unresolvedPadClearanceCount ?? 0,
    );
    this.initialPadClearanceViolationCount = Number(
      stats.initialPadClearanceViolationCount ?? 0,
    );
    this.remainingPadClearanceViolationCount = Number(
      stats.remainingPadClearanceViolationCount ?? 0,
    );
    this.initialPadClearanceViolationCountByClearance = {
      ...((stats.initialPadClearanceViolationCountByClearance ?? {}) as Record<
        string,
        number
      >),
    };
    this.remainingPadClearanceViolationCountByClearance = {
      ...((stats.remainingPadClearanceViolationCountByClearance ??
        {}) as Record<string, number>),
    };
    this.rebuildObstacleIndex();
  }

  private startTraceClearanceRepair() {
    this.phase = "repair-trace-clearance";
    const traceIndices = [
      ...new Set([
        ...this.getOwnedTraceIndices(),
        ...this.expansionPushedTraceIndices,
        ...this.cleanupMutatedTraceIndices,
      ]),
    ];
    const clearanceRepairSolver = new PowerTraceClearanceRepairSolver({
      simpleRouteJson: this.inputProblem,
      traces: this.traces,
      traceIndices,
    });
    clearanceRepairSolver.MAX_ITERATIONS = Math.min(
      clearanceRepairSolver.MAX_ITERATIONS,
      this.getRemainingChildStepBudget(),
    );
    this.clearanceRepairIterationBudget = clearanceRepairSolver.MAX_ITERATIONS;
    this.activeSubSolver = clearanceRepairSolver;
  }

  private stepActiveTraceClearanceRepairSolver() {
    const solver = this.activeSubSolver as PowerTraceClearanceRepairSolver;
    solver.step();
    if (!solver.solved && !solver.failed) return;

    if (solver.solved) {
      this.adoptClearanceRepairOutput(solver);
      this.activeSubSolver = null;
      this.phase = "complete";
      return;
    }

    this.retainFailedSubSolver(solver);
    this.activeSubSolver = null;
    this.phase = "complete";
  }

  private adoptClearanceRepairOutput(solver: PowerTraceClearanceRepairSolver) {
    const clearanceCheckpointAccepted = this.acceptConnectivityCheckpoint(
      solver.getOutput(),
      "clearance-repair",
    );
    this.clearanceRepairCompleted = !solver.budgetLimited;
    const stats = solver.stats as Record<string, unknown>;
    this.connectivityValidationError ??=
      (stats.connectivityValidationError as string | null | undefined) ?? null;
    this.connectivityValidationCount += Number(
      stats.connectivityValidationCount ?? 0,
    );
    const childConnectivityRollbackCount = Number(
      stats.connectivityRollbackCount ?? 0,
    );
    if (childConnectivityRollbackCount > 0) {
      this.connectivityRollbackCount += childConnectivityRollbackCount;
      if (!this.connectivityRollbackPhases.includes("clearance-repair")) {
        this.connectivityRollbackPhases.push("clearance-repair");
      }
      this.connectivityRegressionEndpointIds = [
        ...new Set([
          ...this.connectivityRegressionEndpointIds,
          ...((stats.connectivityRegressionEndpointIds ?? []) as string[]),
        ]),
      ];
    }
    const clearanceMutationsAccepted =
      clearanceCheckpointAccepted && childConnectivityRollbackCount === 0;
    this.clearanceRepairBestEffortAccepted =
      solver.budgetLimited && clearanceMutationsAccepted;
    this.repairedTraceClearanceSegmentCount = clearanceMutationsAccepted
      ? Number(stats.repairedSegmentCount ?? 0)
      : 0;
    this.repairedPadNeckSegmentCount = clearanceMutationsAccepted
      ? Number(stats.repairedPadNeckSegmentCount ?? 0)
      : 0;
    this.unresolvedTraceClearanceSegmentCount = Number(
      stats.unresolvedSegmentCount ?? 0,
    );
    this.rebuildObstacleIndex();
  }

  private stepActiveLayerSolver() {
    const solver = this.activeSubSolver as LayerAwareGridRouteSolver;
    solver.step();
    if (!solver.solved && !solver.failed) return;

    if (solver.solved) {
      const output = solver.getOutput();
      if (output) {
        const collides = this.layerRouteReplacementCollides(output, true);
        const improves = !collides && this.layerRouteImprovesInterval(output);
        const preservesContacts =
          improves && this.layerRoutePreservesSameNetContacts(output);
        if (preservesContacts) {
          this.activeSubSolver = null;
          this.pendingLayerOutput = output;
          this.pendingLayerPushCount = 0;
          if (!this.layerRouteReplacementCollides(output, false)) {
            this.applyLayerRoute(output);
            return;
          }
          if (this.startPendingLayerInflation()) return;
          this.pendingLayerOutput = null;
        }
        if (improves && !preservesContacts) {
          this.sameNetContactRejectionCount++;
        }
      }
    }

    this.retainFailedSubSolver(solver);
    this.activeSubSolver = null;
    if (this.layerAttempt) this.layerAttempt.offsetCursor++;
    this.phase = "try-layer-candidate";
  }

  private layerRouteReplacementCollides(
    output: LayerGridRouteOutput,
    ignoreSoftTraces: boolean,
  ) {
    const trace = this.traces[this.traceIndex];
    const attempt = this.layerAttempt;
    if (!trace || !attempt) return true;
    const connectionNames = this.getTraceConnectionNames(trace);
    const ignoreTraceIndices = ignoreSoftTraces
      ? attempt.softTraceIndices
      : undefined;
    const ignoreRouteRange = {
      start: Math.max(0, attempt.interval.startIndex - 1),
      end: Math.min(trace.route.length - 1, attempt.interval.endIndex + 1),
    };
    const fixedVias = this.getFixedViasOutsideInterval(trace, attempt.interval);

    for (let index = 0; index < output.route.length; index++) {
      const point = output.route[index];
      if (point?.route_type === "via") {
        if (
          this.obstacleIndex.collidesVia({
            point,
            layers: this.obstacleIndex.boardLayers,
            padDiameter: point.via_diameter ?? 0.6,
            holeDiameter:
              point.via_hole_diameter ??
              this.obstacleIndex.defaultViaHoleDiameter,
            connectionNames,
            ignoreTraceIndex: this.traceIndex,
            ignoreTraceIndices,
            otherNewViaPoints: output.route
              .slice(0, index)
              .filter(
                (candidate): candidate is ViaRoutePoint =>
                  candidate.route_type === "via",
              )
              .map((candidate) => ({ x: candidate.x, y: candidate.y })),
            fixedVias,
            ignoreRouteRange,
            obstacleClearance: this.getDesiredPadClearance(output.traceWidth),
            blockSameNetObstacles: true,
            sameNetObstacleClearance: 0,
          })
        ) {
          return true;
        }
        continue;
      }
      const next = output.route[index + 1];
      if (
        point?.route_type !== "wire" ||
        next?.route_type !== "wire" ||
        point.layer !== next.layer
      ) {
        continue;
      }
      if (
        this.obstacleIndex.collides({
          start: point,
          end: next,
          layer: point.layer,
          // Core validates the joint using both endpoint widths.
          width: Math.max(point.width, next.width),
          connectionNames,
          ignoreTraceIndex: this.traceIndex,
          ignoreTraceIndices,
          ignoreRouteRange,
          obstacleClearance: this.getDesiredPadClearance(output.traceWidth),
        })
      ) {
        return true;
      }
    }
    return this.layerRouteBoundaryCollides(output, ignoreSoftTraces);
  }

  private getFixedViasOutsideInterval(
    trace: SimplifiedPcbTrace,
    interval: RouteInterval,
  ) {
    return trace.route.flatMap((point, routeIndex) => {
      if (
        point.route_type !== "via" ||
        (routeIndex >= interval.startIndex && routeIndex <= interval.endIndex)
      ) {
        return [];
      }
      return [
        {
          point: { x: point.x, y: point.y },
          padDiameter: point.via_diameter ?? 0.6,
          holeDiameter:
            point.via_hole_diameter ??
            this.obstacleIndex.defaultViaHoleDiameter,
        },
      ];
    });
  }

  private layerRouteBoundaryCollides(
    output: LayerGridRouteOutput,
    ignoreSoftTraces: boolean,
  ) {
    const trace = this.traces[this.traceIndex]!;
    const attempt = this.layerAttempt!;
    const firstWire = output.route.find(
      (point): point is WireRoutePoint => point.route_type === "wire",
    );
    let lastWire: WireRoutePoint | undefined;
    for (let index = output.route.length - 1; index >= 0; index--) {
      const point = output.route[index];
      if (point?.route_type === "wire") {
        lastWire = point;
        break;
      }
    }
    if (!firstWire || !lastWire) return true;
    const boundaries = [
      {
        outside: trace.route[attempt.interval.startIndex - 1],
        inside: firstWire,
      },
      {
        outside: trace.route[attempt.interval.endIndex + 1],
        inside: lastWire,
      },
    ];
    for (const boundary of boundaries) {
      if (
        !isWire(boundary.outside) ||
        boundary.outside.layer !== boundary.inside.layer
      ) {
        continue;
      }
      if (
        this.obstacleIndex.collides({
          start: boundary.outside,
          end: boundary.inside,
          layer: boundary.inside.layer,
          width: Math.max(boundary.outside.width, boundary.inside.width),
          connectionNames: this.getTraceConnectionNames(trace),
          ignoreTraceIndex: this.traceIndex,
          ignoreTraceIndices: ignoreSoftTraces
            ? attempt.softTraceIndices
            : undefined,
          ignoreRouteRange: {
            start: Math.max(0, attempt.interval.startIndex - 1),
            end: Math.min(
              trace.route.length - 1,
              attempt.interval.endIndex + 1,
            ),
          },
          obstacleClearance: this.getDesiredPadClearance(output.traceWidth),
        })
      ) {
        return true;
      }
    }
    return false;
  }

  private layerRouteImprovesInterval(output: LayerGridRouteOutput) {
    const trace = this.traces[this.traceIndex]!;
    const interval = this.layerAttempt!.interval;
    const before = this.getRouteQuality(
      trace.route.slice(interval.startIndex, interval.endIndex + 1),
    );
    const after = this.getRouteQuality(output.route);
    return (
      after.length <= before.length + 10 + WIDTH_EPSILON &&
      after.deficitArea <=
        before.deficitArea - Math.max(0.05, before.deficitArea * 0.1)
    );
  }

  private getRouteQuality(route: SimplifiedPcbTrace["route"]) {
    let length = 0;
    let deficitArea = 0;
    for (let index = 0; index < route.length - 1; index++) {
      const start = route[index];
      const end = route[index + 1];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) continue;
      const segmentLength = distance(start, end);
      const conservativeWidth = Math.min(start.width, end.width);
      length += segmentLength;
      deficitArea +=
        segmentLength * Math.max(0, this.nominalTraceWidth - conservativeWidth);
    }
    return { length, deficitArea };
  }

  private getLayerInflationCorridor(output: LayerGridRouteOutput) {
    const corridor: InflationCorridorSegment[] = [];
    for (let index = 0; index < output.route.length; index++) {
      const point = output.route[index];
      if (point?.route_type === "via") {
        for (const layer of this.obstacleIndex.boardLayers) {
          corridor.push({
            start: point,
            end: point,
            layer,
            width: point.via_diameter ?? 0.6,
          });
        }
        continue;
      }
      const next = output.route[index + 1];
      if (
        point?.route_type === "wire" &&
        next?.route_type === "wire" &&
        point.layer === next.layer
      ) {
        corridor.push({
          start: point,
          end: next,
          layer: point.layer,
          width: Math.max(point.width, next.width),
        });
      }
    }
    return corridor;
  }

  private startPendingLayerInflation() {
    const output = this.pendingLayerOutput;
    if (!output || this.pendingLayerPushCount >= 2) return false;
    const corridor = this.getLayerInflationCorridor(output);
    if (corridor.length === 0) return false;
    this.pendingLayerPushCount++;
    this.attemptedInflationCount++;
    this.activeSubSolver = new LocalTraceInflationSolver(
      {
        simpleRouteJson: this.inputProblem,
        traces: this.traces,
        powerTraceIndex: this.traceIndex,
        nominalPowerWidth: output.traceWidth,
        mutableTraceIndices: this.mutableBlockerTraceIndices,
        corridor,
        maxRerouteLength: 10,
      },
      {
        connectionNameResolver: this.connectionNameResolver,
        previousIndex: this.obstacleIndex,
      },
    );
    this.phase = "try-trace-inflation";
    return true;
  }

  private applyLayerRoute(output: LayerGridRouteOutput) {
    const trace = this.traces[this.traceIndex]!;
    const interval = this.layerAttempt!.interval;
    const replacement = this.createLayerRouteReplacement(output);

    trace.route.splice(
      interval.startIndex,
      interval.endIndex - interval.startIndex + 1,
      ...replacement,
    );
    if (output.viaCount > 0) this.layerReroutedTraceCount++;
    this.layerRerouteCountByTrace.set(
      this.traceIndex,
      (this.layerRerouteCountByTrace.get(this.traceIndex) ?? 0) + 1,
    );
    this.reroutedSegmentCount++;
    this.insertedViaCount += output.viaCount;
    if (output.viaCount > 0) {
      this.neckedLayerSegmentCount += replacement.filter(
        (point) =>
          point.route_type === "wire" &&
          point.width < this.nominalTraceWidth - WIDTH_EPSILON,
      ).length;
    }
    this.routeSegmentIndex = interval.startIndex;
    this.currentIntervals = [];
    this.layerAttempt = null;
    this.pendingLayerOutput = null;
    this.pendingLayerPushCount = 0;
    this.phase = "evaluate-segment";
  }

  private createLayerRouteReplacement(output: LayerGridRouteOutput) {
    const trace = this.traces[this.traceIndex]!;
    const interval = this.layerAttempt!.interval;
    const originalStart = trace.route[interval.startIndex] as WireRoutePoint;
    const originalEnd = trace.route[interval.endIndex] as WireRoutePoint;
    const replacement = structuredClone(output.route);
    const firstWireIndex = replacement.findIndex(
      (point) => point.route_type === "wire",
    );
    let lastWireIndex = -1;
    for (let index = replacement.length - 1; index >= 0; index--) {
      if (replacement[index]?.route_type === "wire") {
        lastWireIndex = index;
        break;
      }
    }
    if (firstWireIndex >= 0) {
      replacement[firstWireIndex] = {
        ...originalStart,
        ...replacement[firstWireIndex],
      } as WireRoutePoint;
    }
    if (lastWireIndex >= 0) {
      replacement[lastWireIndex] = {
        ...originalEnd,
        ...replacement[lastWireIndex],
      } as WireRoutePoint;
    }
    return replacement;
  }

  private layerRoutePreservesSameNetContacts(output: LayerGridRouteOutput) {
    const trace = this.traces[this.traceIndex]!;
    const interval = this.layerAttempt!.interval;
    return this.routeReplacementPreservesSameNetContacts(
      trace,
      interval,
      this.createLayerRouteReplacement(output),
    );
  }

  private startTraceInflation(trace: SimplifiedPcbTrace, segmentIndex: number) {
    const segmentStart = trace.route[segmentIndex];
    const segmentEnd = trace.route[segmentIndex + 1];
    if (!isWire(segmentStart) || !isWire(segmentEnd)) return false;
    const currentWidth = Math.min(segmentStart.width, segmentEnd.width);
    const targetWidth = this.findBestPushableInflationWidth(
      trace,
      segmentIndex,
      currentWidth,
    );
    if (!targetWidth) return false;
    const corridor = this.getLocalInflationCorridor(
      trace,
      segmentIndex,
      targetWidth,
    );
    if (corridor.length === 0) return false;
    const key = [
      this.traceIndex,
      segmentStart.x,
      segmentStart.y,
      segmentEnd.x,
      segmentEnd.y,
    ].join(":");
    const attemptCount = this.inflationAttemptsBySegment.get(key) ?? 0;
    if (attemptCount >= 2) return false;

    this.inflationAttemptsBySegment.set(key, attemptCount + 1);
    this.activeInflationKey = key;
    this.activeInflationWidth = targetWidth;
    this.attemptedInflationCount++;
    this.activeSubSolver = new LocalTraceInflationSolver(
      {
        simpleRouteJson: this.inputProblem,
        traces: this.traces,
        powerTraceIndex: this.traceIndex,
        nominalPowerWidth: targetWidth,
        mutableTraceIndices: this.mutableBlockerTraceIndices,
        corridor,
        maxRerouteLength: 10,
      },
      {
        connectionNameResolver: this.connectionNameResolver,
        previousIndex: this.obstacleIndex,
      },
    );
    this.phase = "try-trace-inflation";
    return true;
  }

  private hasOnlyPushableTraceBlockers(
    trace: SimplifiedPcbTrace,
    segmentIndex: number,
    targetWidth: number,
  ) {
    const firstAffectedSegment = Math.max(0, segmentIndex - 1);
    const lastAffectedSegment = Math.min(
      trace.route.length - 2,
      segmentIndex + 1,
    );
    const pushableTraceIndices = new Set<number>();

    for (
      let affectedIndex = firstAffectedSegment;
      affectedIndex <= lastAffectedSegment;
      affectedIndex++
    ) {
      const start = trace.route[affectedIndex];
      const end = trace.route[affectedIndex + 1];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) continue;
      const query = {
        start,
        end,
        layer: start.layer,
        width: targetWidth,
        connectionNames: this.getTraceConnectionNames(trace),
        ignoreTraceIndex: this.traceIndex,
        ignoreRouteRange: {
          start: firstAffectedSegment,
          end: lastAffectedSegment + 1,
        },
        obstacleClearance: this.getDesiredPadClearance(targetWidth),
      };
      const collisions = this.obstacleIndex.findCollisions(query);
      if (collisions.length === 0 && this.obstacleIndex.collides(query)) {
        return false;
      }
      for (const collision of collisions) {
        if (collision.kind !== "trace" || collision.traceIndex === undefined) {
          return false;
        }
        const blockingTrace = this.traces[collision.traceIndex];
        if (!blockingTrace) return false;
        const connection = this.findConnectionForTrace(blockingTrace);
        if (
          !connection ||
          getRequestedTraceWidth(this.inputProblem, blockingTrace, connection) >=
            targetWidth - WIDTH_EPSILON
        ) {
          return false;
        }
        pushableTraceIndices.add(collision.traceIndex);
      }
    }

    // Pushing a small local bundle remains predictable; larger bundles should
    // be handled by the board-level router rather than a post-route repair.
    return pushableTraceIndices.size > 0 && pushableTraceIndices.size <= 2;
  }

  private findBestPushableInflationWidth(
    trace: SimplifiedPcbTrace,
    segmentIndex: number,
    currentWidth: number,
  ) {
    const quantum = this.nominalTraceWidth >= 0.5 ? 0.05 : 0.0125;
    for (
      let targetWidth = this.nominalTraceWidth;
      targetWidth > currentWidth + WIDTH_EPSILON;
      targetWidth -= quantum
    ) {
      const quantizedTarget = Number(targetWidth.toFixed(6));
      if (
        this.hasOnlyPushableTraceBlockers(trace, segmentIndex, quantizedTarget)
      ) {
        return quantizedTarget;
      }
    }
    return null;
  }

  private stepActiveInflationSolver() {
    const solver = this.activeSubSolver as LocalTraceInflationSolver;
    solver.step();
    if (!solver.solved && !solver.failed) return;

    if (solver.solved) {
      const output = solver.getOutput();
      const contactsArePreserved =
        output &&
        this.sameNetContactsArePreserved(
          this.traces[output.pushedTraceIndex]!.route,
          output.traces[output.pushedTraceIndex]!.route,
          this.getTraceConnectionNames(this.traces[output.pushedTraceIndex]!),
          output.pushedTraceIndex,
        );
      if (output && contactsArePreserved) {
        this.traces = output.traces;
        this.pushedTraceCount++;
        this.expansionPushedTraceIndices.add(output.pushedTraceIndex);
        if (output.strategy === "elastic") this.elasticPushedTraceCount++;
        this.activeSubSolver = null;
        this.activeInflationKey = null;
        this.activeInflationWidth = null;
        this.rebuildObstacleIndex();
        if (this.pendingLayerOutput) {
          if (
            !this.layerRouteReplacementCollides(
              this.pendingLayerOutput,
              false,
            ) &&
            this.layerRoutePreservesSameNetContacts(this.pendingLayerOutput)
          ) {
            this.applyLayerRoute(this.pendingLayerOutput);
            return;
          }
          if (this.startPendingLayerInflation()) return;
          this.pendingLayerOutput = null;
          this.pendingLayerPushCount = 0;
          if (this.layerAttempt) this.layerAttempt.offsetCursor++;
          this.phase = "try-layer-candidate";
          return;
        }
        this.phase = "evaluate-segment";
        return;
      }
      if (output && !contactsArePreserved) {
        this.sameNetContactRejectionCount++;
      }
    }

    this.retainFailedSubSolver(solver);
    if (this.activeInflationKey) {
      this.inflationAttemptsBySegment.set(this.activeInflationKey, 2);
    }
    this.activeInflationKey = null;
    this.activeInflationWidth = null;
    this.activeSubSolver = null;
    if (this.pendingLayerOutput) {
      this.pendingLayerOutput = null;
      this.pendingLayerPushCount = 0;
      if (this.layerAttempt) this.layerAttempt.offsetCursor++;
      this.phase = "try-layer-candidate";
      return;
    }
    this.phase = "evaluate-segment";
  }

  private getLocalInflationCorridor(
    trace: SimplifiedPcbTrace,
    segmentIndex: number,
    targetWidth: number,
  ): InflationCorridorSegment[] {
    const firstPoint = trace.route[segmentIndex];
    const secondPoint = trace.route[segmentIndex + 1];
    if (
      !isWire(firstPoint) ||
      !isWire(secondPoint) ||
      firstPoint.layer !== secondPoint.layer
    ) {
      return [];
    }

    const maximumCorridorLength = clamp(targetWidth * 4, 2, 4);
    const halfCorridorLength = maximumCorridorLength / 2;
    let startIndex = segmentIndex;
    let distanceBefore = 0;
    while (startIndex > 0) {
      const start = trace.route[startIndex - 1];
      const end = trace.route[startIndex];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) break;
      const segmentLength = distance(start, end);
      if (distanceBefore + segmentLength > halfCorridorLength + WIDTH_EPSILON)
        break;
      distanceBefore += segmentLength;
      startIndex--;
    }

    let endIndex = segmentIndex + 1;
    let distanceAfter = 0;
    while (endIndex < trace.route.length - 1) {
      const start = trace.route[endIndex];
      const end = trace.route[endIndex + 1];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) break;
      const segmentLength = distance(start, end);
      if (distanceAfter + segmentLength > halfCorridorLength + WIDTH_EPSILON)
        break;
      distanceAfter += segmentLength;
      endIndex++;
    }

    // Spend unused room from either half of the 10 mm window on the other
    // side. This keeps the affected area small while still covering a full
    // corridor when the blocked segment is close to one endpoint.
    let remainingDistance =
      maximumCorridorLength - distanceBefore - distanceAfter;
    while (remainingDistance > WIDTH_EPSILON && startIndex > 0) {
      const start = trace.route[startIndex - 1];
      const end = trace.route[startIndex];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) break;
      const segmentLength = distance(start, end);
      if (segmentLength > remainingDistance + WIDTH_EPSILON) break;
      remainingDistance -= segmentLength;
      startIndex--;
    }
    while (
      remainingDistance > WIDTH_EPSILON &&
      endIndex < trace.route.length - 1
    ) {
      const start = trace.route[endIndex];
      const end = trace.route[endIndex + 1];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) break;
      const segmentLength = distance(start, end);
      if (segmentLength > remainingDistance + WIDTH_EPSILON) break;
      remainingDistance -= segmentLength;
      endIndex++;
    }

    const corridor: InflationCorridorSegment[] = [];
    for (let index = startIndex; index < endIndex; index++) {
      const start = trace.route[index];
      const end = trace.route[index + 1];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) continue;
      corridor.push({
        start,
        end,
        layer: start.layer,
        width: targetWidth,
      });
    }
    return corridor;
  }

  private applyGridRoute(output: GridRouteOutput) {
    const trace = this.traces[this.traceIndex]!;
    const interval = this.currentIntervals[this.intervalCursor]!;
    const replacement = this.createGridRouteReplacement(output);
    trace.route.splice(
      interval.startIndex,
      interval.endIndex - interval.startIndex + 1,
      ...replacement,
    );
    this.reroutedSegmentCount++;
    this.routeSegmentIndex = interval.startIndex + replacement.length - 1;
    this.currentIntervals = [];
    this.phase = "evaluate-segment";
  }

  private createGridRouteReplacement(output: GridRouteOutput) {
    const trace = this.traces[this.traceIndex]!;
    const interval = this.currentIntervals[this.intervalCursor]!;
    const startPoint = trace.route[interval.startIndex] as WireRoutePoint;
    const endPoint = trace.route[interval.endIndex] as WireRoutePoint;
    const replacement: WireRoutePoint[] = output.points.map((point) => ({
      route_type: "wire",
      x: point.x,
      y: point.y,
      width: output.traceWidth,
      layer: startPoint.layer,
    }));
    replacement[0]!.width = Math.max(startPoint.width, output.traceWidth);
    replacement[replacement.length - 1]!.width = Math.max(
      endPoint.width,
      output.traceWidth,
    );
    return replacement;
  }

  private gridRoutePreservesSameNetContacts(output: GridRouteOutput) {
    const trace = this.traces[this.traceIndex]!;
    const interval = this.currentIntervals[this.intervalCursor]!;
    return this.routeReplacementPreservesSameNetContacts(
      trace,
      interval,
      this.createGridRouteReplacement(output),
    );
  }

  private routeReplacementPreservesSameNetContacts(
    trace: SimplifiedPcbTrace,
    interval: RouteInterval,
    replacement: SimplifiedPcbTrace["route"],
  ) {
    const connectionNames = this.getTraceConnectionNames(trace);
    const originalIntervalContacts = this.getSameNetContactIds(
      trace.route.slice(interval.startIndex, interval.endIndex + 1),
      connectionNames,
      this.traceIndex,
    );
    const contactsOutsideInterval = new Set([
      ...this.getSameNetContactIds(
        trace.route.slice(0, interval.startIndex + 1),
        connectionNames,
        this.traceIndex,
      ),
      ...this.getSameNetContactIds(
        trace.route.slice(interval.endIndex),
        connectionNames,
        this.traceIndex,
      ),
    ]);
    const requiredContacts = new Set(
      [...originalIntervalContacts].filter(
        (contactId) => !contactsOutsideInterval.has(contactId),
      ),
    );
    if (requiredContacts.size === 0) return true;
    const replacementContacts = this.getSameNetContactIds(
      replacement,
      connectionNames,
      this.traceIndex,
    );
    return [...requiredContacts].every((contactId) =>
      replacementContacts.has(contactId),
    );
  }

  private sameNetContactsArePreserved(
    before: SimplifiedPcbTrace["route"],
    after: SimplifiedPcbTrace["route"],
    connectionNames: string[],
    ignoreTraceIndex: number,
  ) {
    const beforeContacts = this.getSameNetContactIds(
      before,
      connectionNames,
      ignoreTraceIndex,
    );
    if (beforeContacts.size === 0) return true;
    const afterContacts = this.getSameNetContactIds(
      after,
      connectionNames,
      ignoreTraceIndex,
    );
    return [...beforeContacts].every((contactId) =>
      afterContacts.has(contactId),
    );
  }

  private getSameNetContactIds(
    route: SimplifiedPcbTrace["route"],
    connectionNames: string[],
    ignoreTraceIndex: number,
  ) {
    const contactIds = new Set<string>();
    for (let index = 0; index < route.length; index++) {
      const point = route[index];
      if (point?.route_type === "via") {
        for (const layer of this.getViaLayers(point)) {
          for (const contactId of this.obstacleIndex.getSameNetCopperContactIds(
            {
              start: point,
              end: point,
              layer,
              width: point.via_diameter ?? 0.6,
              connectionNames,
              ignoreTraceIndex,
            },
          )) {
            contactIds.add(contactId);
          }
        }
        continue;
      }
      const next = route[index + 1];
      if (
        point?.route_type !== "wire" ||
        next?.route_type !== "wire" ||
        point.layer !== next.layer
      ) {
        continue;
      }
      for (const contactId of this.obstacleIndex.getSameNetCopperContactIds({
        start: point,
        end: next,
        layer: point.layer,
        width: Math.min(point.width, next.width),
        connectionNames,
        ignoreTraceIndex,
      })) {
        contactIds.add(contactId);
      }
    }
    return contactIds;
  }

  private getViaLayers(via: ViaRoutePoint) {
    const fromIndex = this.obstacleIndex.boardLayers.indexOf(via.from_layer);
    const toIndex = this.obstacleIndex.boardLayers.indexOf(via.to_layer);
    if (fromIndex < 0 || toIndex < 0) return this.obstacleIndex.boardLayers;
    return this.obstacleIndex.boardLayers.slice(
      Math.min(fromIndex, toIndex),
      Math.max(fromIndex, toIndex) + 1,
    );
  }

  private gridRouteReplacementCollides(output: GridRouteOutput) {
    const trace = this.traces[this.traceIndex]!;
    const interval = this.currentIntervals[this.intervalCursor]!;
    const originalStart = trace.route[interval.startIndex] as WireRoutePoint;
    const originalEnd = trace.route[interval.endIndex] as WireRoutePoint;
    const connectionNames = this.getTraceConnectionNames(trace);

    for (let index = 0; index < output.points.length - 1; index++) {
      const proposedWidth = Math.max(
        output.traceWidth,
        index === 0 ? originalStart.width : 0,
        index === output.points.length - 2 ? originalEnd.width : 0,
      );
      if (
        this.obstacleIndex.collides({
          start: output.points[index]!,
          end: output.points[index + 1]!,
          layer: originalStart.layer,
          width: proposedWidth,
          connectionNames,
          ignoreTraceIndex: this.traceIndex,
          ignoreRouteRange: {
            start: Math.max(0, interval.startIndex - 1),
            end: Math.min(trace.route.length - 1, interval.endIndex + 1),
          },
          obstacleClearance: this.getDesiredPadClearance(proposedWidth),
        })
      ) {
        return true;
      }
    }
    return false;
  }

  private gridRouteBoundaryCollides(output: GridRouteOutput) {
    const trace = this.traces[this.traceIndex]!;
    const interval = this.currentIntervals[this.intervalCursor]!;
    const connectionNames = this.getTraceConnectionNames(trace);
    const boundaries = [
      {
        startIndex: interval.startIndex - 1,
        endIndex: interval.startIndex,
      },
      { startIndex: interval.endIndex, endIndex: interval.endIndex + 1 },
    ];

    for (const boundary of boundaries) {
      const start = trace.route[boundary.startIndex];
      const end = trace.route[boundary.endIndex];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) {
        continue;
      }
      if (
        this.obstacleIndex.collides({
          start,
          end,
          layer: start.layer,
          // Core's joint/transition clearance is conservative around route
          // points, so validate both endpoint widths at splice boundaries.
          width: Math.max(start.width, end.width, output.traceWidth),
          connectionNames,
          ignoreTraceIndex: this.traceIndex,
          ignoreRouteRange: {
            start: boundary.startIndex,
            end: boundary.endIndex,
          },
          obstacleClearance: this.getDesiredPadClearance(
            Math.max(start.width, end.width, output.traceWidth),
          ),
        })
      ) {
        return true;
      }
    }
    return false;
  }

  private canExpandSegmentAndEndpoints(
    trace: SimplifiedPcbTrace,
    segmentIndex: number,
    connectionNames: string[],
    targetWidth = this.nominalTraceWidth,
  ) {
    const firstAffectedSegment = Math.max(0, segmentIndex - 1);
    const lastAffectedSegment = Math.min(
      trace.route.length - 2,
      segmentIndex + 1,
    );

    for (
      let affectedIndex = firstAffectedSegment;
      affectedIndex <= lastAffectedSegment;
      affectedIndex++
    ) {
      const affectedStart = trace.route[affectedIndex];
      const affectedEnd = trace.route[affectedIndex + 1];
      if (
        !isWire(affectedStart) ||
        !isWire(affectedEnd) ||
        affectedStart.layer !== affectedEnd.layer
      ) {
        continue;
      }
      const touchesExpandedPoint =
        affectedIndex <= segmentIndex + 1 && affectedIndex + 1 >= segmentIndex;
      // Although a serialized wire segment takes its width from its first
      // point, core validates the copper transition around both endpoints.
      // Checking adjacent segments at the larger endpoint width keeps the
      // standalone solver aligned with the fully rendered board DRC.
      const proposedWidth = Math.max(
        affectedStart.width,
        affectedEnd.width,
        touchesExpandedPoint ? targetWidth : 0,
      );
      if (
        this.obstacleIndex.collides({
          start: affectedStart,
          end: affectedEnd,
          layer: affectedStart.layer,
          width: proposedWidth,
          connectionNames,
          ignoreTraceIndex: this.traceIndex,
          ignoreRouteRange: {
            start: firstAffectedSegment,
            end: lastAffectedSegment + 1,
          },
          obstacleClearance: this.getDesiredPadClearance(proposedWidth),
        })
      ) {
        return false;
      }
    }
    return true;
  }

  private findMaximumSafeInPlaceWidth(
    trace: SimplifiedPcbTrace,
    segmentIndex: number,
    connectionNames: string[],
  ) {
    const start = trace.route[segmentIndex];
    const end = trace.route[segmentIndex + 1];
    if (!isWire(start) || !isWire(end)) return 0;
    const currentWidth = Math.min(start.width, end.width);
    if (
      this.probeInPlaceWidth(
        trace,
        segmentIndex,
        connectionNames,
        this.nominalTraceWidth,
      )
    ) {
      return this.nominalTraceWidth;
    }

    let lowerWidth = currentWidth;
    let upperWidth = this.nominalTraceWidth;
    for (let probe = 0; probe < 7; probe++) {
      const candidateWidth = (lowerWidth + upperWidth) / 2;
      if (candidateWidth <= lowerWidth + WIDTH_EPSILON) break;
      if (
        this.probeInPlaceWidth(
          trace,
          segmentIndex,
          connectionNames,
          candidateWidth,
        )
      ) {
        lowerWidth = candidateWidth;
      } else {
        upperWidth = candidateWidth;
      }
    }

    const quantum = this.nominalTraceWidth >= 0.5 ? 0.025 : 0.0125;
    const quantizedWidth = Math.max(
      currentWidth,
      Math.floor((lowerWidth + WIDTH_EPSILON) / quantum) * quantum,
    );
    if (
      quantizedWidth > currentWidth + WIDTH_EPSILON &&
      this.probeInPlaceWidth(
        trace,
        segmentIndex,
        connectionNames,
        quantizedWidth,
      )
    ) {
      return quantizedWidth;
    }
    return currentWidth;
  }

  private probeInPlaceWidth(
    trace: SimplifiedPcbTrace,
    segmentIndex: number,
    connectionNames: string[],
    width: number,
  ) {
    this.inPlaceWidthProbeCount++;
    return this.canExpandSegmentAndEndpoints(
      trace,
      segmentIndex,
      connectionNames,
      width,
    );
  }

  private maximizeGridRouteWidth(output: GridRouteOutput) {
    if (output.traceWidth >= this.nominalTraceWidth - WIDTH_EPSILON) {
      return output;
    }
    let lowerWidth = output.traceWidth;
    let upperWidth = this.nominalTraceWidth;
    for (let probe = 0; probe < 7; probe++) {
      const candidateWidth = (lowerWidth + upperWidth) / 2;
      const candidate = { ...output, traceWidth: candidateWidth };
      if (
        !this.gridRouteReplacementCollides(candidate) &&
        !this.gridRouteBoundaryCollides(candidate)
      ) {
        lowerWidth = candidateWidth;
      } else {
        upperWidth = candidateWidth;
      }
    }

    const quantum = this.nominalTraceWidth >= 0.5 ? 0.025 : 0.0125;
    const quantizedWidth = Math.max(
      output.traceWidth,
      Math.floor((lowerWidth + WIDTH_EPSILON) / quantum) * quantum,
    );
    if (quantizedWidth > output.traceWidth + WIDTH_EPSILON) {
      const candidate = { ...output, traceWidth: quantizedWidth };
      if (
        !this.gridRouteReplacementCollides(candidate) &&
        !this.gridRouteBoundaryCollides(candidate)
      ) {
        this.pathWidthUpgradeCount++;
        return candidate;
      }
    }
    return output;
  }

  private getExponentialIntervalCandidates(
    trace: SimplifiedPcbTrace,
    blockedSegmentIndex: number,
    nominalWidth: number,
  ) {
    const anchors = this.getExponentialIndices(
      trace,
      blockedSegmentIndex,
      -1,
      nominalWidth,
      5,
    );
    const targets = this.getExponentialIndices(
      trace,
      blockedSegmentIndex,
      1,
      nominalWidth,
      10,
    ).filter((index) => index > blockedSegmentIndex);
    const intervals: Array<{
      startIndex: number;
      endIndex: number;
      routeLength: number;
    }> = [];

    for (const startIndex of anchors) {
      for (const endIndex of targets) {
        const routeLength = this.getRouteIntervalLength(
          trace,
          startIndex,
          endIndex,
        );
        if (routeLength > 10 + WIDTH_EPSILON) continue;
        intervals.push({ startIndex, endIndex, routeLength });
      }
    }

    return intervals
      .sort((a, b) => a.routeLength - b.routeLength)
      .filter(
        (interval, index, all) =>
          all.findIndex(
            (candidate) =>
              candidate.startIndex === interval.startIndex &&
              candidate.endIndex === interval.endIndex,
          ) === index,
      )
      .slice(0, 10)
      .map(({ startIndex, endIndex }) => ({ startIndex, endIndex }));
  }

  private getExponentialIndices(
    trace: SimplifiedPcbTrace,
    originIndex: number,
    direction: -1 | 1,
    nominalWidth: number,
    maximumDistance: number,
  ) {
    const indices = [originIndex];
    let cumulativeDistance = 0;
    let threshold = Math.max(nominalWidth, 0.3);
    let currentIndex = originIndex;
    let furthestIndex = originIndex;

    while (true) {
      const nextIndex = currentIndex + direction;
      if (nextIndex < 0 || nextIndex >= trace.route.length) break;
      const current = trace.route[currentIndex];
      const next = trace.route[nextIndex];
      if (!isWire(current) || !isWire(next) || current.layer !== next.layer)
        break;
      const segmentLength = distance(current, next);
      if (cumulativeDistance + segmentLength > maximumDistance + WIDTH_EPSILON)
        break;
      cumulativeDistance += segmentLength;
      currentIndex = nextIndex;
      furthestIndex = nextIndex;
      if (cumulativeDistance + WIDTH_EPSILON >= threshold) {
        indices.push(nextIndex);
        threshold *= 2;
      }
    }
    if (!indices.includes(furthestIndex)) indices.push(furthestIndex);
    return indices;
  }

  private getRouteIntervalLength(
    trace: SimplifiedPcbTrace,
    startIndex: number,
    endIndex: number,
  ) {
    let length = 0;
    for (let index = startIndex; index < endIndex; index++) {
      const start = trace.route[index];
      const end = trace.route[index + 1];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) {
        return Number.POSITIVE_INFINITY;
      }
      length += distance(start, end);
    }
    return length;
  }

  private getCandidateWidths(nominalWidth: number) {
    const minimumWidth = this.inputProblem.minTraceWidth;
    return uniqueDescending([
      nominalWidth,
      nominalWidth * 0.875,
      nominalWidth * 0.75,
      nominalWidth * 0.625,
      nominalWidth * 0.5,
      nominalWidth * 0.375,
      nominalWidth * 0.25,
      minimumWidth,
    ]).filter((width) => width >= minimumWidth - WIDTH_EPSILON);
  }

  private getGridResolutions(traceWidth: number) {
    return uniqueDescending([
      Math.max(0.1, Math.min(0.5, traceWidth / 2)),
      Math.max(0.1, Math.min(0.25, traceWidth / 3)),
    ]);
  }

  private resolveNominalTraceWidth(trace: SimplifiedPcbTrace) {
    const connection = this.findConnectionForTrace(trace);
    return getNominalTraceWidth(this.inputProblem, trace, connection);
  }

  private getDesiredPadClearance(nominalWidth = this.nominalTraceWidth) {
    const baseClearance = Math.max(
      this.inputProblem.defaultObstacleMargin ?? 0,
      this.inputProblem.minTraceToPadEdgeClearance ?? 0,
      0.1,
    );
    if (nominalWidth < 0.5 - WIDTH_EPSILON) return baseClearance;
    // Width recovery gets first choice of the existing corridor. The cleanup
    // phase then reroutes full-width copper away from pads transactionally,
    // avoiding an early clearance constraint that would preserve long necks.
    if (this.phase !== "cleanup") return baseClearance;
    return Math.max(
      baseClearance,
      this.options.powerTraceToPadClearance ?? nominalWidth / 2,
    );
  }

  private findConnectionForTrace(trace: SimplifiedPcbTrace) {
    const cached = this.connectionByTraceId.get(trace.pcb_trace_id);
    if (cached !== undefined) return cached ?? undefined;
    const traceNames = this.getTraceConnectionNames(trace);
    const connection =
      this.inputProblem.connections.find((candidate) =>
        this.connectionMatchesTrace(candidate, traceNames),
      ) ?? null;
    this.connectionByTraceId.set(trace.pcb_trace_id, connection);
    return connection ?? undefined;
  }

  private getOwnedTraceIndices() {
    return [...this.selectedOwnedTraceIndices];
  }

  private connectionMatchesTrace(
    connection: SimpleRouteConnection,
    traceNames: string[],
  ) {
    return [
      connection.name,
      connection.source_trace_id,
      connection.rootConnectionName,
      connection.netConnectionName,
      ...(connection.mergedConnectionNames ?? []),
    ]
      .filter((name): name is string => Boolean(name))
      .some((name) => traceNames.includes(name));
  }

  private getTraceConnectionNames(trace: SimplifiedPcbTrace) {
    return [
      trace.connection_name,
      trace.source_trace_id,
      trace.rootConnectionName,
      ...(trace.mergedConnectionNames ?? []),
    ].filter((name): name is string => Boolean(name));
  }

  private traceMeetsNominalWidth(
    trace: SimplifiedPcbTrace,
    nominalWidth: number,
  ) {
    return trace.route.every(
      (point) =>
        point.route_type !== "wire" ||
        point.width >= nominalWidth - WIDTH_EPSILON,
    );
  }

  private findNextUnderWidthSegment(
    trace: SimplifiedPcbTrace,
    startIndex: number,
    nominalWidth: number,
  ) {
    for (let index = startIndex; index < trace.route.length - 1; index++) {
      const start = trace.route[index];
      const end = trace.route[index + 1];
      if (!isWire(start) || !isWire(end) || start.layer !== end.layer) continue;
      if (
        start.width < nominalWidth - WIDTH_EPSILON ||
        end.width < nominalWidth - WIDTH_EPSILON
      ) {
        return index;
      }
    }
    return -1;
  }

  private getMutatedImmutableTraceIds(candidateTraces: SimplifiedPcbTrace[]) {
    return this.immutableTraceIndices.flatMap((traceIndex) => {
      const trace = candidateTraces[traceIndex];
      return JSON.stringify(trace) ===
        this.initialImmutableTraceSignatures.get(traceIndex)
        ? []
        : [
            trace?.pcb_trace_id ??
              this.traces[traceIndex]?.pcb_trace_id ??
              String(traceIndex),
          ];
    });
  }

  private getImmutableViaViolationSignatures(
    candidateTraces: SimplifiedPcbTrace[],
  ) {
    const violationSignatures = new Set<string>();
    if (this.immutableTraceIndices.length === 0) return violationSignatures;
    const resolver = new ConnectionNameResolver(
      this.inputProblem,
      candidateTraces,
    );
    const index = new SpatialObstacleIndex(
      this.inputProblem,
      candidateTraces,
      undefined,
      [],
      resolver,
    );
    for (const traceIndex of this.immutableTraceIndices) {
      const trace = candidateTraces[traceIndex];
      if (!trace) continue;
      const connectionNames = [
        trace.pcb_trace_id,
        trace.connection_name,
        trace.source_trace_id,
        trace.rootConnectionName,
        ...(trace.mergedConnectionNames ?? []),
        ...(trace.connectsTo ?? []),
      ].filter((name): name is string => Boolean(name));
      for (let routeIndex = 0; routeIndex < trace.route.length; routeIndex++) {
        const point = trace.route[routeIndex];
        if (point?.route_type !== "via") continue;
        const viaId = `${trace.pcb_trace_id}:${routeIndex}`;
        const signatures = index.getViaViolationSignatures({
          point,
          layers: index.boardLayers,
          padDiameter:
            point.via_diameter ??
            this.inputProblem.min_via_pad_diameter ??
            this.inputProblem.minViaPadDiameter ??
            this.inputProblem.minViaDiameter ??
            0.6,
          holeDiameter: point.via_hole_diameter ?? index.defaultViaHoleDiameter,
          connectionNames,
          ignoreTraceIndex: traceIndex,
          ignoreRouteRange: { start: routeIndex, end: routeIndex },
          blockSameNetObstacles: true,
          sameNetObstacleClearance: 0,
        });
        for (const signature of signatures) {
          violationSignatures.add(`${viaId}|${signature}`);
        }
      }
    }
    return violationSignatures;
  }

  private countViolatingImmutableVias(signatures: Set<string>) {
    return new Set([...signatures].map((signature) => signature.split("|")[0]))
      .size;
  }

  private acceptConnectivityCheckpoint(
    candidateTraces: SimplifiedPcbTrace[],
    phase: ConnectivityCheckpointPhase,
  ) {
    this.connectivityValidationCount++;
    let connectivityUnsafe = false;
    let immutableSafetyUnsafe = false;
    try {
      const validation = this.connectivityInvariant.validate(candidateTraces);
      const mutatedImmutableTraceIds =
        this.getMutatedImmutableTraceIds(candidateTraces);
      const immutableViaViolationSignatures =
        this.getImmutableViaViolationSignatures(candidateTraces);
      const newImmutableViaViolationSignatures = [
        ...immutableViaViolationSignatures,
      ].filter(
        (signature) =>
          !this.lastSafeImmutableViaViolationSignatures.has(signature),
      );
      const worsenedImmutableViaViolations =
        newImmutableViaViolationSignatures.length > 0;
      connectivityUnsafe = !validation.safe;
      immutableSafetyUnsafe =
        mutatedImmutableTraceIds.length > 0 || worsenedImmutableViaViolations;
      this.connectivityValidationError ??= validation.validationError ?? null;
      if (!connectivityUnsafe && !immutableSafetyUnsafe) {
        this.traces = structuredClone(candidateTraces);
        this.lastConnectivitySafeTraces = structuredClone(candidateTraces);
        this.remainingImmutableViaViolationCount =
          this.countViolatingImmutableVias(immutableViaViolationSignatures);
        this.remainingImmutableViaViolationPairCount =
          immutableViaViolationSignatures.size;
        this.lastSafeImmutableViaViolationSignatures =
          immutableViaViolationSignatures;
        // Preserve connectivity gained by a successful phase as well as the
        // original input connectivity. Later phases may merge components but
        // may not split the latest validated partition.
        this.connectivityInvariant = new PhysicalConnectivityInvariant(
          this.inputProblem,
          this.lastConnectivitySafeTraces,
        );
        return true;
      }
      this.immutableTraceMutationIds = [
        ...new Set([
          ...this.immutableTraceMutationIds,
          ...mutatedImmutableTraceIds,
        ]),
      ];
      if (worsenedImmutableViaViolations) {
        this.immutableViaViolationRollbackCount++;
        this.attemptedImmutableViaViolationCount =
          this.countViolatingImmutableVias(immutableViaViolationSignatures);
        this.attemptedImmutableViaViolationPairCount =
          immutableViaViolationSignatures.size;
        this.immutableViaViolationRegressionIds = [
          ...new Set([
            ...this.immutableViaViolationRegressionIds,
            ...newImmutableViaViolationSignatures,
          ]),
        ];
      }
      this.connectivityRegressionEndpointIds = [
        ...new Set([
          ...this.connectivityRegressionEndpointIds,
          ...validation.regressions.flatMap(
            (regression) => regression.baselineEndpointLabels,
          ),
        ]),
      ];
    } catch (error) {
      connectivityUnsafe = true;
      this.connectivityValidationError =
        error instanceof Error ? error.message : String(error);
    }

    if (connectivityUnsafe) {
      this.connectivityRollbackCount++;
      if (!this.connectivityRollbackPhases.includes(phase)) {
        this.connectivityRollbackPhases.push(phase);
      }
    }
    if (immutableSafetyUnsafe) {
      this.immutableSafetyRollbackCount++;
      if (!this.immutableSafetyRollbackPhases.includes(phase)) {
        this.immutableSafetyRollbackPhases.push(phase);
      }
    }
    if (phase === "expansion") {
      if (connectivityUnsafe) {
        this.rollbackConnectivityRegressedExpansion();
      } else {
        this.rollbackImmutableUnsafeExpansion();
      }
    } else {
      this.restoreLastConnectivitySafeTraces();
    }
    this.remainingImmutableViaViolationCount = this.countViolatingImmutableVias(
      this.lastSafeImmutableViaViolationSignatures,
    );
    this.remainingImmutableViaViolationPairCount =
      this.lastSafeImmutableViaViolationSignatures.size;
    return false;
  }

  private rebuildObstacleIndex() {
    this.obstacleIndex = new SpatialObstacleIndex(
      this.inputProblem,
      this.traces,
      this.traceIndex,
      [],
      this.connectionNameResolver,
      {
        useDirectionIndependentTraceClearances:
          this.phase === "widen-in-place-at-search-limit",
        previousIndex: this.obstacleIndex,
      },
    );
  }

  private retainFailedSubSolver(solver: BaseSolver) {
    this.failedSubSolverCount++;
    this.failedSubSolvers ??= [];
    if (this.failedSubSolvers.length < MAX_RETAINED_FAILED_SUBSOLVERS) {
      this.failedSubSolvers.push(solver);
      return;
    }
    // Keep the earliest failures that explain how the search entered a bad
    // region, plus the latest failure for current-state debugging. Retaining
    // every rejected grid keeps large search structures alive indefinitely.
    this.failedSubSolvers[MAX_RETAINED_FAILED_SUBSOLVERS - 1] = solver;
  }

  override tryFinalAcceptance() {
    this.finalAcceptanceUsed = true;
    let adoptedFinalizationChild = false;
    if (this.activeSubSolver instanceof PowerTraceCleanupSolver) {
      this.activeSubSolver.tryFinalAcceptance();
      this.adoptCleanupOutput(this.activeSubSolver);
      adoptedFinalizationChild = true;
    } else if (
      this.activeSubSolver instanceof PowerTraceClearanceRepairSolver
    ) {
      this.activeSubSolver.tryFinalAcceptance();
      this.adoptClearanceRepairOutput(this.activeSubSolver);
      adoptedFinalizationChild = true;
    }
    if (
      !adoptedFinalizationChild &&
      this.phase !== "cleanup" &&
      this.phase !== "repair-trace-clearance" &&
      this.phase !== "complete"
    ) {
      this.discardInFlightExpansion();
    }
    this.activeSubSolver = null;
    this.pendingLayerOutput = null;
    this.pendingLayerPushCount = 0;
    this.activeInflationKey = null;
    this.activeInflationWidth = null;
    this.layerAttempt = null;
    this.acceptConnectivityCheckpoint(this.traces, "final");
    this.traceIndex = this.traces.length;
    this.phase = "complete";
    this.rebuildObstacleIndex();
    this.progress = 1;
    this.solved = true;
    this.stats = this.createStats();
  }

  private createStats() {
    this.statsMaxIterations = this.MAX_ITERATIONS;
    return {
      phase: this.phase,
      pass: this.passIndex + 1,
      completedPassCount: this.completedPassCount,
      lastNormalizedWidthDeficitGain: this.lastNormalizedWidthDeficitGain,
      normalizedWidthDeficitGainByPass: [
        ...this.normalizedWidthDeficitGainByPass,
      ],
      plateauReached: this.plateauReached,
      traceIndex: this.traceIndex,
      traceCount: this.traces.length,
      selectedTraceCount: this.traceOrder.length,
      routeSegmentIndex: this.routeSegmentIndex,
      nominalTraceWidth: this.nominalTraceWidth,
      intervalCursor: this.intervalCursor,
      intervalCount: this.currentIntervals.length,
      candidateWidth: this.candidateWidths[this.widthCursor],
      gridSize: this.gridResolutions[this.resolutionCursor],
      gridOffsetVariant: this.offsetCursor,
      keptTraceCount: this.keptTraceCount,
      recreatedTraceCount: this.recreatedTraceCount,
      expandedSegmentCount: this.expandedSegmentCount,
      intermediateExpandedSegmentCount: this.intermediateExpandedSegmentCount,
      pathWidthUpgradeCount: this.pathWidthUpgradeCount,
      inPlaceWidthProbeCount: this.inPlaceWidthProbeCount,
      reroutedSegmentCount: this.reroutedSegmentCount,
      unresolvedSegmentCount: this.unresolvedSegmentCount,
      attemptedGridCount: this.attemptedGridCount,
      attemptedLayerGridCount: this.attemptedLayerGridCount,
      attemptedInflationCount: this.attemptedInflationCount,
      activeInflationWidth: this.activeInflationWidth,
      pushedTraceCount: this.pushedTraceCount,
      elasticPushedTraceCount: this.elasticPushedTraceCount,
      layerReroutedTraceCount: this.layerReroutedTraceCount,
      insertedViaCount: this.insertedViaCount,
      neckedLayerSegmentCount: this.neckedLayerSegmentCount,
      removedViaPairCount: this.removedViaPairCount,
      removedViaCount: this.removedViaCount,
      simplifiedPathCount: this.simplifiedPathCount,
      normalizedSegmentCount: this.normalizedSegmentCount,
      cleanupClearanceShoveCount: this.cleanupClearanceShoveCount,
      relocatedViaCount: this.relocatedViaCount,
      unresolvedViaCount: this.unresolvedViaCount,
      initialImmutableViaViolationCount: this.initialImmutableViaViolationCount,
      remainingImmutableViaViolationCount:
        this.remainingImmutableViaViolationCount,
      initialImmutableViaViolationPairCount:
        this.initialImmutableViaViolationPairCount,
      remainingImmutableViaViolationPairCount:
        this.remainingImmutableViaViolationPairCount,
      skippedImmutableViaRepairCount: this.remainingImmutableViaViolationCount,
      immutableViaViolationRollbackCount:
        this.immutableViaViolationRollbackCount,
      attemptedImmutableViaViolationCount:
        this.attemptedImmutableViaViolationCount,
      attemptedImmutableViaViolationPairCount:
        this.attemptedImmutableViaViolationPairCount,
      immutableViaViolationRegressionIds: [
        ...this.immutableViaViolationRegressionIds,
      ],
      immutableTraceMutationIds: [...this.immutableTraceMutationIds],
      padClearanceRerouteCount: this.padClearanceRerouteCount,
      unresolvedPadClearanceCount: this.unresolvedPadClearanceCount,
      repairedTraceClearanceSegmentCount:
        this.repairedTraceClearanceSegmentCount,
      repairedPadNeckSegmentCount: this.repairedPadNeckSegmentCount,
      unresolvedTraceClearanceSegmentCount:
        this.unresolvedTraceClearanceSegmentCount,
      sameNetContactRejectionCount: this.sameNetContactRejectionCount,
      connectivityValidationCount: this.connectivityValidationCount,
      connectivityRollbackCount: this.connectivityRollbackCount,
      connectivityRollbackPhases: [...this.connectivityRollbackPhases],
      immutableSafetyRollbackCount: this.immutableSafetyRollbackCount,
      immutableSafetyRollbackPhases: [...this.immutableSafetyRollbackPhases],
      connectivityRegressionEndpointIds: [
        ...this.connectivityRegressionEndpointIds,
      ],
      connectivityValidationError: this.connectivityValidationError,
      connectivityRollbackMutationStats:
        this.connectivityRollbackMutationStats === null
          ? null
          : { ...this.connectivityRollbackMutationStats },
      immutableSafetyRollbackMutationStats:
        this.immutableSafetyRollbackMutationStats === null
          ? null
          : { ...this.immutableSafetyRollbackMutationStats },
      expansionPushedTraceIndices: [...this.expansionPushedTraceIndices],
      cleanupMutatedTraceIndices: [...this.cleanupMutatedTraceIndices],
      discardedExpansionMutationStats:
        this.discardedExpansionMutationStats === null
          ? null
          : { ...this.discardedExpansionMutationStats },
      initialPadClearanceViolationCount: this.initialPadClearanceViolationCount,
      remainingPadClearanceViolationCount:
        this.remainingPadClearanceViolationCount,
      initialPadClearanceViolationCountByClearance: {
        ...this.initialPadClearanceViolationCountByClearance,
      },
      remainingPadClearanceViolationCountByClearance: {
        ...this.remainingPadClearanceViolationCountByClearance,
      },
      budgetLimitedExpansion: this.budgetLimitedExpansion,
      finalAcceptanceUsed: this.finalAcceptanceUsed,
      cleanupCompleted: this.cleanupCompleted,
      clearanceRepairCompleted: this.clearanceRepairCompleted,
      cleanupBestEffortAccepted: this.cleanupBestEffortAccepted,
      clearanceRepairBestEffortAccepted: this.clearanceRepairBestEffortAccepted,
      cleanupStatus: this.connectivityRollbackPhases.includes("cleanup")
        ? "connectivity_rollback"
        : this.immutableSafetyRollbackPhases.includes("cleanup")
          ? "immutable_safety_rollback"
          : this.cleanupBestEffortAccepted
            ? "budget_limited"
            : this.cleanupCompleted
              ? "completed"
              : this.phase === "cleanup"
                ? "in_progress"
                : "not_started",
      clearanceRepairStatus: this.connectivityRollbackPhases.includes(
        "clearance-repair",
      )
        ? "connectivity_rollback"
        : this.immutableSafetyRollbackPhases.includes("clearance-repair")
          ? "immutable_safety_rollback"
          : this.clearanceRepairBestEffortAccepted
            ? "budget_limited"
            : this.clearanceRepairCompleted
              ? "completed"
              : this.phase === "repair-trace-clearance"
                ? "in_progress"
                : "not_started",
      cleanupIterationBudget: this.cleanupIterationBudget,
      clearanceRepairIterationBudget: this.clearanceRepairIterationBudget,
      completionReason:
        this.phase !== "complete" && !this.solved
          ? null
          : this.connectivityRollbackCount > 0
            ? "connectivity_rollback"
            : this.immutableSafetyRollbackCount > 0
              ? "immutable_safety_rollback"
              : this.connectivityValidationError
                ? "connectivity_validation_unavailable"
                : this.finalAcceptanceUsed
                  ? "total_iteration_budget"
                  : this.budgetLimitedExpansion
                    ? "expansion_budget"
                    : this.cleanupBestEffortAccepted
                      ? "cleanup_budget"
                      : this.clearanceRepairBestEffortAccepted
                        ? "clearance_repair_budget"
                        : this.remainingImmutableViaViolationCount > 0
                          ? "immutable_via_violations_preserved"
                          : "completed",
      resultStatus:
        this.finalAcceptanceUsed ||
        this.budgetLimitedExpansion ||
        this.cleanupBestEffortAccepted ||
        this.clearanceRepairBestEffortAccepted ||
        this.connectivityRollbackCount > 0 ||
        this.immutableSafetyRollbackCount > 0 ||
        this.connectivityValidationError !== null ||
        this.remainingImmutableViaViolationCount > 0
          ? "best_effort"
          : "complete",
      failedSubSolverCount: this.failedSubSolverCount,
      retainedFailedSubSolverCount: this.failedSubSolvers?.length ?? 0,
      expansionIterationBudget: this.getExpansionIterationBudget(),
      finalizationIterationReserve: this.getFinalizationIterationReserve(),
      spatialIndexRectCount: this.obstacleIndex.items.length,
    };
  }

  computeProgress() {
    if (this.solved || this.phase === "complete") return 1;
    if (this.budgetLimitedExpansion) return 0.99;
    if (this.traceOrder.length === 0) return 1;
    return Math.min(
      0.99,
      (this.passIndex +
        Math.max(0, this.traceOrderCursor) / this.traceOrder.length) /
        this.maxPassCount,
    );
  }

  override getConstructorParams() {
    return [this.inputProblem, this.options];
  }

  override getOutput(): PowerTraceExpanderOutput {
    return structuredClone(this.lastConnectivitySafeTraces);
  }

  override visualize(): GraphicsObject {
    const lines: NonNullable<GraphicsObject["lines"]> = [];
    const circles: NonNullable<GraphicsObject["circles"]> = [];
    for (let traceIndex = 0; traceIndex < this.traces.length; traceIndex++) {
      const trace = this.traces[traceIndex]!;
      const nominalWidth = this.resolveNominalTraceWidth(trace);
      for (const point of trace.route) {
        if (point.route_type !== "via") continue;
        circles.push({
          center: point,
          radius: (point.via_diameter ?? 0.6) / 2,
          fill: "#d4a017",
          stroke: "#7a5700",
        });
      }
      for (
        let routeIndex = 0;
        routeIndex < trace.route.length - 1;
        routeIndex++
      ) {
        const start = trace.route[routeIndex];
        const end = trace.route[routeIndex + 1];
        if (!isWire(start) || !isWire(end) || start.layer !== end.layer)
          continue;
        const isCurrent =
          traceIndex === this.traceIndex &&
          routeIndex === this.routeSegmentIndex;
        const meetsWidth =
          start.width >= nominalWidth - WIDTH_EPSILON &&
          end.width >= nominalWidth - WIDTH_EPSILON;
        const isBottom = start.layer === "bottom";
        lines.push({
          points: [start, end],
          strokeColor: isCurrent
            ? "#ff8c00"
            : meetsWidth
              ? isBottom
                ? "#2468c7"
                : "#169c45"
              : isBottom
                ? "#8b4bb8"
                : "#cc3344",
          strokeWidth: Math.max(start.width, end.width),
        });
      }
    }
    return {
      coordinateSystem: "cartesian",
      title: `Power trace expander: ${this.phase}`,
      lines,
      points: [],
      circles,
      rects: this.obstacleIndex.items
        .filter((item) => item.kind === "obstacle")
        .slice(0, 2_000)
        .map((item) => ({
          center: {
            x: (item.minX + item.maxX) / 2,
            y: (item.minY + item.maxY) / 2,
          },
          width: item.maxX - item.minX,
          height: item.maxY - item.minY,
          fill: "rgba(80,80,80,0.12)",
          stroke: "rgba(80,80,80,0.35)",
        })),
      texts: [],
    };
  }
}
