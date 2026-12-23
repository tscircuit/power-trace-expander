import Flatbush from "flatbush";
import { ConnectionNameResolver } from "./ConnectionNameResolver";
import {
  createBoardOutlineClearanceChecker,
  createObstacleIndexItems,
  createSegmentIndexItems,
  distancePointToSegment,
  distanceSegmentToPolygon,
  distanceSegmentToSegment,
  getDirectionIndependentTraceClearanceSegments,
  segmentIntersectsRect,
  segmentsWithinDistance,
  segmentWithinPolygonDistance,
} from "./geometry";
import type {
  CollisionQuery,
  IndexedObstacle,
  Obstacle,
  SimpleRouteJson,
  SimplifiedPcbTrace,
  ViaCollisionQuery,
} from "./types";

type ConnectedPad = {
  obstacle: Obstacle;
  canonicalConnectionNames: ReadonlySet<string>;
};

type LayerCollisionIndex = {
  index: Flatbush | null;
  itemIndices: number[];
};

type ConnectionNames = IndexedObstacle["connectionNames"];

/** Index items of one trace with a copy of the copper they describe. */
type IndexedTrace = {
  route: SimplifiedPcbTrace["route"];
  routeThicknessMode: SimplifiedPcbTrace["route_thickness_mode"];
  isDynamic: boolean;
  connectionNames: ConnectionNames;
  items: IndexedObstacle[];
};

type SpatialObstacleIndexOptions = {
  useDirectionIndependentTraceClearances?: boolean;
  /** Index of the same board to take over the items of unchanged traces from. */
  previousIndex?: SpatialObstacleIndex;
};

const getBoardLayers = (layerCount: number) => [
  "top",
  ...Array.from(
    { length: Math.max(0, layerCount - 2) },
    (_, index) => `inner${index + 1}`,
  ),
  ...(layerCount > 1 ? ["bottom"] : []),
];

const haveSameCopper = (
  a: SimplifiedPcbTrace["route"],
  b: SimplifiedPcbTrace["route"],
): boolean =>
  a.length === b.length &&
  a.every((first, index) => {
    const second = b[index]!;
    if (first.route_type === "wire") {
      return (
        second.route_type === "wire" &&
        first.x === second.x &&
        first.y === second.y &&
        first.layer === second.layer &&
        first.width === second.width &&
        first.start_width === second.start_width &&
        first.end_width === second.end_width
      );
    }
    if (first.route_type === "via") {
      return (
        second.route_type === "via" &&
        first.x === second.x &&
        first.y === second.y &&
        first.via_diameter === second.via_diameter &&
        first.via_hole_diameter === second.via_hole_diameter
      );
    }
    // Other route points add no index items.
    return first.route_type === second.route_type;
  });

export class SpatialObstacleIndex {
  readonly items: IndexedObstacle[];
  readonly clearance: number;
  readonly minViaEdgeToPadEdgeClearance: number | undefined;
  readonly minPadEdgeToPadEdgeClearance: number;
  readonly holeClearance: number;
  readonly boardEdgeClearance: number;
  readonly boardLayers: string[];
  readonly minViaHoleEdgeToViaHoleEdgeClearance: number;
  readonly defaultViaHoleDiameter: number;
  readonly bounds: SimpleRouteJson["bounds"];
  private readonly checkBoardOutlineClearance?: ReturnType<
    typeof createBoardOutlineClearanceChecker
  >;
  private readonly maxIndexedViaHoleDiameter: number;
  private readonly index: Flatbush | null;
  private readonly collisionIndexesByLayer = new Map<
    string,
    LayerCollisionIndex
  >();
  private readonly connectionNameSets: ReadonlySet<string>[];
  private readonly copperObjectIds: string[];
  private readonly connectionNameResolver: ConnectionNameResolver;
  private readonly connectedPads: ConnectedPad[];
  private readonly dynamicTraceIndex?: number;
  private readonly useDirectionIndependentTraceClearances: boolean;
  private readonly indexedTraces = new Map<string, IndexedTrace>();

  constructor(
    simpleRouteJson: SimpleRouteJson,
    traces: SimplifiedPcbTrace[],
    dynamicTraceIndex?: number,
    extraItems: IndexedObstacle[] = [],
    connectionNameResolver = new ConnectionNameResolver(
      simpleRouteJson,
      traces,
    ),
    {
      useDirectionIndependentTraceClearances = false,
      previousIndex,
    }: SpatialObstacleIndexOptions = {},
  ) {
    this.useDirectionIndependentTraceClearances =
      useDirectionIndependentTraceClearances;
    this.bounds = simpleRouteJson.bounds;
    if (simpleRouteJson.boardOutline) {
      this.checkBoardOutlineClearance = createBoardOutlineClearanceChecker(
        simpleRouteJson.boardOutline,
      );
    }
    this.boardLayers = getBoardLayers(simpleRouteJson.layerCount);
    this.dynamicTraceIndex = dynamicTraceIndex;
    this.clearance = Math.max(
      simpleRouteJson.defaultObstacleMargin ?? 0,
      simpleRouteJson.minTraceToPadEdgeClearance ?? 0,
      0.1,
    );
    this.minViaEdgeToPadEdgeClearance =
      simpleRouteJson.minViaEdgeToPadEdgeClearance;
    this.holeClearance =
      simpleRouteJson.minTraceToHoleEdgeClearance ?? this.clearance;
    this.minPadEdgeToPadEdgeClearance =
      simpleRouteJson.minPadEdgeToPadEdgeClearance ?? this.clearance;
    this.boardEdgeClearance =
      simpleRouteJson.minBoardEdgeClearance ?? this.clearance;
    this.minViaHoleEdgeToViaHoleEdgeClearance = Math.max(
      simpleRouteJson.minViaHoleEdgeToViaHoleEdgeClearance ?? 0,
      0.1,
    );
    this.defaultViaHoleDiameter =
      simpleRouteJson.min_via_hole_diameter ??
      simpleRouteJson.minViaHoleDiameter ??
      0.3;
    const previousTraces =
      previousIndex?.useDirectionIndependentTraceClearances ===
      useDirectionIndependentTraceClearances
        ? previousIndex.indexedTraces
        : undefined;
    this.items = [
      ...simpleRouteJson.obstacles.flatMap((obstacle, obstacleIndex) =>
        createObstacleIndexItems(obstacle).map((item) => ({
          ...item,
          copperObjectId: `obstacle:${obstacleIndex}`,
        })),
      ),
      ...this.createTraceItems(simpleRouteJson.fixedTraces ?? [], {
        fixed: true,
        previousTraces,
      }),
      ...this.createTraceItems(traces, { fixed: false, previousTraces }),
      ...extraItems,
    ];
    this.maxIndexedViaHoleDiameter = this.items.reduce(
      (maximum, item) =>
        item.kind === "via"
          ? Math.max(
              maximum,
              item.viaHoleDiameter ?? this.defaultViaHoleDiameter,
            )
          : maximum,
      this.defaultViaHoleDiameter,
    );
    this.connectionNameResolver = connectionNameResolver;
    connectionNameResolver.setCacheableObstacles(simpleRouteJson.obstacles);
    // Rectangles approximating one copper object share its alias array.
    // Resolve that array once per index, including large copper-pour aliases.
    const canonicalNamesByAliases = new Map<
      ConnectionNames,
      ReadonlySet<string>
    >();
    this.connectionNameSets = this.items.map((item) => {
      let canonicalNames = canonicalNamesByAliases.get(item.connectionNames);
      if (!canonicalNames) {
        canonicalNames = connectionNameResolver.canonicalizeToSet(
          item.connectionNames,
        );
        canonicalNamesByAliases.set(item.connectionNames, canonicalNames);
      }
      return canonicalNames;
    });
    this.copperObjectIds = this.items.map(
      (item, itemIndex) => item.copperObjectId ?? `indexed-item:${itemIndex}`,
    );
    this.connectedPads = simpleRouteJson.obstacles.flatMap((obstacle) => {
      if (
        !obstacle.connectedTo.some(
          (name) =>
            name.startsWith("pcb_smtpad_") ||
            name.startsWith("pcb_plated_hole_"),
        )
      ) {
        return [];
      }
      return [
        {
          obstacle,
          canonicalConnectionNames: connectionNameResolver.canonicalizeToSet(
            obstacle.connectedTo,
          ),
        },
      ];
    });
    this.index = this.items.length > 0 ? new Flatbush(this.items.length) : null;
    for (const item of this.items) {
      this.index!.add(item.minX, item.minY, item.maxX, item.maxY);
    }
    this.index?.finish();
  }

  private createTraceItems(
    traces: SimplifiedPcbTrace[],
    {
      fixed,
      previousTraces,
    }: { fixed: boolean; previousTraces?: ReadonlyMap<string, IndexedTrace> },
  ): IndexedObstacle[] {
    const items: IndexedObstacle[] = [];
    for (let traceIndex = 0; traceIndex < traces.length; traceIndex++) {
      const trace = traces[traceIndex]!;
      const indexedTraceIndex = fixed ? undefined : traceIndex;
      const copperObjectId = `${fixed ? "fixed-trace" : "trace"}:${traceIndex}`;
      const isDynamicTrace = !fixed && traceIndex === this.dynamicTraceIndex;
      const connectionNames = [
        trace.connection_name,
        trace.source_trace_id,
        trace.rootConnectionName,
        ...(trace.mergedConnectionNames ?? []),
        ...(trace.connectsTo ?? []),
      ].filter((name): name is string => Boolean(name));
      const previousTrace = previousTraces?.get(copperObjectId);
      if (
        previousTrace &&
        previousTrace.isDynamic === isDynamicTrace &&
        previousTrace.routeThicknessMode === trace.route_thickness_mode &&
        previousTrace.connectionNames.length === connectionNames.length &&
        previousTrace.connectionNames.every(
          (name, nameIndex) => name === connectionNames[nameIndex],
        ) &&
        haveSameCopper(previousTrace.route, trace.route)
      ) {
        this.indexedTraces.set(copperObjectId, previousTrace);
        for (const item of previousTrace.items) items.push(item);
        continue;
      }
      const firstItemIndex = items.length;
      const clearanceSegments =
        !isDynamicTrace && this.useDirectionIndependentTraceClearances
          ? getDirectionIndependentTraceClearanceSegments(trace)
          : undefined;

      for (let routeIndex = 0; routeIndex < trace.route.length; routeIndex++) {
        const point = trace.route[routeIndex]!;
        if (point.route_type === "via") {
          const diameter = point.via_diameter ?? 0.6;
          items.push({
            minX: point.x - diameter / 2,
            minY: point.y - diameter / 2,
            maxX: point.x + diameter / 2,
            maxY: point.y + diameter / 2,
            // Core emits a through via on every copper layer between the
            // requested endpoints. Treating it as board-wide is conservative
            // for the common two-layer case and correct for multilayer boards.
            layers: this.boardLayers,
            kind: "via",
            connectionNames,
            copperObjectId,
            traceIndex: indexedTraceIndex,
            routeStartIndex: routeIndex,
            routeEndIndex: routeIndex,
            viaHoleDiameter:
              point.via_hole_diameter ?? this.defaultViaHoleDiameter,
            exactShape: {
              type: "circle",
              center: { x: point.x, y: point.y },
              radius: diameter / 2,
            },
          });
        }

        // Dynamic wire copper is replaced in place and must not block its own
        // reroute. Its existing vias remain mechanically fixed, though, and
        // must participate in same-net drill spacing checks.
        if (isDynamicTrace) continue;

        const next = trace.route[routeIndex + 1];
        const segment = clearanceSegments
          ? clearanceSegments[routeIndex]
          : point.route_type === "wire" &&
              next?.route_type === "wire" &&
              point.layer === next.layer
            ? {
                start: point,
                end: next,
                layer: point.layer,
                width: point.width,
              }
            : undefined;
        if (!segment) continue;
        items.push(
          ...createSegmentIndexItems({
            start: segment.start,
            end: segment.end,
            width: segment.width,
            base: {
              layers: [segment.layer],
              kind: "trace",
              connectionNames,
              copperObjectId,
              traceIndex: indexedTraceIndex,
              routeStartIndex: routeIndex,
              routeEndIndex: routeIndex + 1,
            },
          }),
        );
      }
      this.indexedTraces.set(copperObjectId, {
        // Solvers edit route points in place.
        route: trace.route.map((point) => ({ ...point })),
        routeThicknessMode: trace.route_thickness_mode,
        isDynamic: isDynamicTrace,
        connectionNames,
        items: items.slice(firstItemIndex),
      });
    }
    return items;
  }

  collides(query: CollisionQuery): boolean {
    if (this.isOutsideBoard(query)) return true;
    const { radius, candidates, canonicalConnectionNames } =
      this.getCollisionCandidates(query, true);
    for (const itemIndex of candidates) {
      if (this.itemCollides(itemIndex, query, radius, canonicalConnectionNames))
        return true;
    }
    return false;
  }

  /**
   * Prepare fixed net, layer and clearance rules for segments inside a region.
   * The returned checker owns its local index for the lifetime of one search.
   */
  createSegmentCollisionChecker(
    query: CollisionQuery,
    bounds: SimpleRouteJson["bounds"],
  ): (start: CollisionQuery["start"], end: CollisionQuery["end"]) => boolean {
    const { radius, candidates, canonicalConnectionNames } =
      this.getCollisionCandidates(
        {
          ...query,
          start: { x: bounds.minX, y: bounds.minY },
          end: { x: bounds.maxX, y: bounds.maxY },
        },
        true,
      );
    const blockers: { item: IndexedObstacle; radius: number }[] = [];
    for (const itemIndex of candidates) {
      const itemRadius = this.getItemCollisionRadius(
        itemIndex,
        query,
        canonicalConnectionNames,
      );
      if (itemRadius !== null) {
        blockers.push({ item: this.items[itemIndex]!, radius: itemRadius });
      }
    }
    const index = blockers.length ? new Flatbush(blockers.length) : null;
    for (const { item, radius: itemRadius } of blockers) {
      // Exact predicates include a 1e-9 contact tolerance. The prepared
      // broadphase must enclose it, including expansion-rounding error.
      const extent = Math.max(
        Math.abs(item.minX),
        Math.abs(item.minY),
        Math.abs(item.maxX),
        Math.abs(item.maxY),
      );
      const indexedRadius =
        itemRadius +
        1e-9 +
        Number.EPSILON * (extent + Math.abs(itemRadius)) * 4;
      index!.add(
        item.minX - indexedRadius,
        item.minY - indexedRadius,
        item.maxX + indexedRadius,
        item.maxY + indexedRadius,
      );
    }
    index?.finish();
    // The query is private to this synchronous checker and never escapes.
    // Prepare its geometry callback once instead of allocating it per edge.
    const segment = { ...query };
    let minX = 0,
      minY = 0,
      maxX = 0,
      maxY = 0;
    const collides = (match: number): boolean => {
      const blocker = blockers[match]!;
      const item = blocker.item;
      // Retain ordinary-query boundary decisions as well as exact geometry.
      if (
        maxX < item.minX ||
        maxY < item.minY ||
        minX > item.maxX ||
        minY > item.maxY
      )
        return false;
      return this.itemGeometryCollides(item, segment, blocker.radius);
    };
    return (start, end): boolean => {
      if (
        Math.min(start.x, end.x) < bounds.minX ||
        Math.min(start.y, end.y) < bounds.minY ||
        Math.max(start.x, end.x) > bounds.maxX ||
        Math.max(start.y, end.y) > bounds.maxY
      ) {
        throw new Error("Segment exceeds its prepared collision bounds");
      }
      segment.start = start;
      segment.end = end;
      if (this.isOutsideBoard(segment)) return true;
      minX = Math.min(start.x, end.x) - radius;
      minY = Math.min(start.y, end.y) - radius;
      maxX = Math.max(start.x, end.x) + radius;
      maxY = Math.max(start.y, end.y) + radius;
      return (
        index?.collides(
          Math.min(start.x, end.x),
          Math.min(start.y, end.y),
          Math.max(start.x, end.x),
          Math.max(start.y, end.y),
          collides,
        ) ?? false
      );
    };
  }

  findCollisions(query: CollisionQuery): IndexedObstacle[] {
    const { radius, candidates, canonicalConnectionNames } =
      this.getCollisionCandidates(query);
    const collisions: IndexedObstacle[] = [];
    for (const itemIndex of candidates) {
      if (
        this.itemCollides(itemIndex, query, radius, canonicalConnectionNames)
      ) {
        collisions.push(this.items[itemIndex]!);
      }
    }
    return collisions;
  }

  /**
   * Returns the external same-net copper objects physically touched by a
   * routed copper segment. Unlike clearance collision checks, this uses zero
   * spacing so callers can preserve intentional pad and branch junctions.
   */
  getSameNetCopperContactIds(query: CollisionQuery): Set<string> {
    const queryRadius = query.width / 2;
    const candidates =
      this.index?.search(
        Math.min(query.start.x, query.end.x) - queryRadius,
        Math.min(query.start.y, query.end.y) - queryRadius,
        Math.max(query.start.x, query.end.x) + queryRadius,
        Math.max(query.start.y, query.end.y) + queryRadius,
      ) ?? [];
    const canonicalConnectionNames = new Set(
      this.connectionNameResolver.canonicalize(query.connectionNames),
    );
    const contacts = new Set<string>();

    for (const itemIndex of candidates) {
      const item = this.items[itemIndex]!;
      if (!item.layers.includes(query.layer)) continue;
      if (
        item.traceIndex === query.ignoreTraceIndex ||
        query.ignoreTraceIndices?.includes(item.traceIndex ?? -1)
      ) {
        continue;
      }
      if (
        ![...this.connectionNameSets[itemIndex]!].some((name) =>
          canonicalConnectionNames.has(name),
        )
      ) {
        continue;
      }
      if (!this.itemCopperTouches(item, query, queryRadius)) continue;
      contacts.add(this.copperObjectIds[itemIndex]!);
    }

    return contacts;
  }

  getConnectedPadWidthLimit(query: CollisionQuery): number | null {
    if (
      Math.hypot(query.end.x - query.start.x, query.end.y - query.start.y) <=
      1e-5
    ) {
      return null;
    }
    const startLimit = this.getConnectedPadWidthLimitAtPoint(
      query,
      query.start,
    );
    const endLimit = this.getConnectedPadWidthLimitAtPoint(query, query.end);
    if (startLimit === null) return endLimit;
    if (endLimit === null) return startLimit;
    return Math.min(startLimit, endLimit);
  }

  getConnectedPadWidthLimitAtPoint(
    query: CollisionQuery,
    point: { x: number; y: number },
  ): number | null {
    const padsAtPoint = this.getConnectedPadsAtPoint(query, point);
    if (padsAtPoint.length === 0) return null;
    return Math.max(
      ...padsAtPoint.map(({ obstacle }) =>
        this.getPadWidthNormalToQuery(obstacle, query),
      ),
    );
  }

  getConnectedPadEndpointWidthLimitAtPoint(
    query: CollisionQuery,
    point: { x: number; y: number },
  ): number | null {
    const padsAtPoint = this.getConnectedPadsAtPoint(query, point);
    if (padsAtPoint.length === 0) return null;
    return Math.max(
      ...padsAtPoint.map(({ obstacle }) => {
        const localPoint = this.getObstacleLocalPoint(point, obstacle);
        return Math.max(
          0,
          2 *
            Math.min(
              obstacle.width / 2 - Math.abs(localPoint.x),
              obstacle.height / 2 - Math.abs(localPoint.y),
            ),
        );
      }),
    );
  }

  getConnectedPadBoundaryPoint(
    query: CollisionQuery,
    endpoint: "start" | "end",
  ): { x: number; y: number } | null {
    const inside = endpoint === "start" ? query.start : query.end;
    const outside = endpoint === "start" ? query.end : query.start;
    const padsAtPoint = this.getConnectedPadsAtPoint(query, inside);
    const pad = padsAtPoint.sort(
      (a, b) =>
        this.getPadWidthNormalToQuery(b.obstacle, query) -
        this.getPadWidthNormalToQuery(a.obstacle, query),
    )[0];
    if (!pad || this.pointIsInsideObstacle(outside, pad.obstacle)) return null;
    return this.getObstacleBoundaryPoint(inside, outside, pad.obstacle);
  }

  private getConnectedPadsAtPoint(
    query: CollisionQuery,
    point: { x: number; y: number },
  ): ConnectedPad[] {
    const canonicalConnectionNames = new Set(
      this.connectionNameResolver.canonicalize(query.connectionNames),
    );
    return this.connectedPads.filter(
      ({ obstacle, canonicalConnectionNames: padConnectionNames }) =>
        obstacle.layers.includes(query.layer) &&
        [...padConnectionNames].some((name) =>
          canonicalConnectionNames.has(name),
        ) &&
        this.pointIsInsideObstacle(point, obstacle),
    );
  }

  private pointIsInsideObstacle(
    point: { x: number; y: number },
    obstacle: Obstacle,
  ) {
    const { x: localX, y: localY } = this.getObstacleLocalPoint(
      point,
      obstacle,
    );
    return (
      Math.abs(localX) <= obstacle.width / 2 + 1e-9 &&
      Math.abs(localY) <= obstacle.height / 2 + 1e-9
    );
  }

  private getObstacleLocalPoint(
    point: { x: number; y: number },
    obstacle: Obstacle,
  ) {
    const radians = -((obstacle.ccwRotationDegrees ?? 0) * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    const dx = point.x - obstacle.center.x;
    const dy = point.y - obstacle.center.y;
    return { x: dx * cos - dy * sin, y: dx * sin + dy * cos };
  }

  private getPadWidthNormalToQuery(
    obstacle: Obstacle,
    query: CollisionQuery,
  ): number {
    const dx = query.end.x - query.start.x;
    const dy = query.end.y - query.start.y;
    const length = Math.hypot(dx, dy);
    if (length <= 1e-9) return Math.min(obstacle.width, obstacle.height);

    const normalX = -dy / length;
    const normalY = dx / length;
    const radians = -((obstacle.ccwRotationDegrees ?? 0) * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    const localNormalX = normalX * cos - normalY * sin;
    const localNormalY = normalX * sin + normalY * cos;
    return (
      Math.abs(localNormalX) * obstacle.width +
      Math.abs(localNormalY) * obstacle.height
    );
  }

  private getObstacleBoundaryPoint(
    inside: { x: number; y: number },
    outside: { x: number; y: number },
    obstacle: Obstacle,
  ): { x: number; y: number } | null {
    const radians = -((obstacle.ccwRotationDegrees ?? 0) * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    const toLocal = (point: { x: number; y: number }) => {
      const dx = point.x - obstacle.center.x;
      const dy = point.y - obstacle.center.y;
      return { x: dx * cos - dy * sin, y: dx * sin + dy * cos };
    };
    const localInside = toLocal(inside);
    const localOutside = toLocal(outside);
    const delta = {
      x: localOutside.x - localInside.x,
      y: localOutside.y - localInside.y,
    };
    const candidates: number[] = [];
    if (Math.abs(delta.x) > 1e-12) {
      const boundaryX = delta.x > 0 ? obstacle.width / 2 : -obstacle.width / 2;
      candidates.push((boundaryX - localInside.x) / delta.x);
    }
    if (Math.abs(delta.y) > 1e-12) {
      const boundaryY =
        delta.y > 0 ? obstacle.height / 2 : -obstacle.height / 2;
      candidates.push((boundaryY - localInside.y) / delta.y);
    }
    const exitT = Math.min(
      ...candidates.filter((value) => value >= 0 && value <= 1),
    );
    if (!Number.isFinite(exitT)) return null;
    return {
      x: inside.x + (outside.x - inside.x) * exitT,
      y: inside.y + (outside.y - inside.y) * exitT,
    };
  }

  getConnectedLayersAtPoint(point: { x: number; y: number }, names: string[]) {
    const canonicalNames = new Set(
      this.connectionNameResolver.canonicalize(names),
    );
    const layers = new Set<string>();
    const candidates =
      this.index?.search(point.x, point.y, point.x, point.y) ?? [];
    for (const itemIndex of candidates) {
      const item = this.items[itemIndex]!;
      if (item.kind !== "obstacle") continue;
      if (
        ![...this.connectionNameSets[itemIndex]!].some((name) =>
          canonicalNames.has(name),
        )
      ) {
        continue;
      }
      const containsPoint =
        item.exactShape?.type === "polygon"
          ? distanceSegmentToPolygon(point, point, item.exactShape.points) <=
            1e-9
          : item.exactShape?.type === "circle"
            ? Math.hypot(
                item.exactShape.center.x - point.x,
                item.exactShape.center.y - point.y,
              ) <=
              item.exactShape.radius + 1e-9
            : point.x >= item.minX - 1e-9 &&
              point.x <= item.maxX + 1e-9 &&
              point.y >= item.minY - 1e-9 &&
              point.y <= item.maxY + 1e-9;
      if (containsPoint) {
        for (const layer of item.layers) layers.add(layer);
      }
    }
    return [...layers];
  }

  /**
   * Checks a prospective through via. Copper clearance follows ordinary
   * same-net semantics, while drill-to-drill clearance applies even to vias
   * on the same net because the fabrication constraint is mechanical.
   */
  collidesVia(query: ViaCollisionQuery): boolean {
    return this.getViaViolationSignatures(query).size > 0;
  }

  /**
   * Returns stable rule/object signatures for every via violation. This lets
   * phase checkpoints distinguish a newly introduced collider from unrelated
   * baseline debt on the same via.
   */
  getViaViolationSignatures(query: ViaCollisionQuery): Set<string> {
    const violations = new Set<string>();
    for (const layer of query.layers) {
      const collisionQuery: CollisionQuery = {
        isVia: true,
        start: query.point,
        end: query.point,
        layer,
        width: query.padDiameter,
        connectionNames: query.connectionNames,
        ignoreTraceIndex: query.ignoreTraceIndex,
        ignoreTraceIndices: query.ignoreTraceIndices,
        ignoreRouteRange: query.ignoreRouteRange,
        obstacleClearance: Math.max(
          query.obstacleClearance ?? this.clearance,
          this.minViaEdgeToPadEdgeClearance ?? 0,
        ),
        blockSameNetObstacles: query.blockSameNetObstacles,
        sameNetObstacleClearance: query.sameNetObstacleClearance,
      };
      if (this.isOutsideBoard(collisionQuery)) {
        violations.add(`board-edge:${layer}`);
      }
      const { radius, candidates, canonicalConnectionNames } =
        this.getCollisionCandidates(collisionQuery);
      for (const itemIndex of candidates) {
        if (
          this.itemCollides(
            itemIndex,
            collisionQuery,
            radius,
            canonicalConnectionNames,
          )
        ) {
          violations.add(
            `copper:${layer}:${this.getViolationObjectId(itemIndex)}`,
          );
        }
      }
    }

    const minimumNewViaSpacing =
      query.holeDiameter + this.minViaHoleEdgeToViaHoleEdgeClearance;
    for (const point of query.otherNewViaPoints ?? []) {
      if (
        Math.hypot(point.x - query.point.x, point.y - query.point.y) <
        minimumNewViaSpacing - 1e-9
      ) {
        violations.add(
          `new-via-drill:${point.x},${point.y}:${query.holeDiameter}`,
        );
      }
    }

    const fixedVias = query.fixedVias ?? [];
    for (
      let fixedViaIndex = 0;
      fixedViaIndex < fixedVias.length;
      fixedViaIndex++
    ) {
      const via = fixedVias[fixedViaIndex]!;
      const minimumSpacing =
        query.holeDiameter / 2 +
        via.holeDiameter / 2 +
        this.minViaHoleEdgeToViaHoleEdgeClearance;
      if (
        Math.hypot(via.point.x - query.point.x, via.point.y - query.point.y) <
        minimumSpacing - 1e-9
      ) {
        violations.add(
          `fixed-via-drill:${fixedViaIndex}:${via.point.x},${via.point.y}:${via.holeDiameter}`,
        );
      }
    }

    const indexedViaSearchRadius =
      query.holeDiameter / 2 +
      this.maxIndexedViaHoleDiameter / 2 +
      this.minViaHoleEdgeToViaHoleEdgeClearance;
    const indexedViaCandidates =
      this.index?.search(
        query.point.x - indexedViaSearchRadius,
        query.point.y - indexedViaSearchRadius,
        query.point.x + indexedViaSearchRadius,
        query.point.y + indexedViaSearchRadius,
      ) ?? [];
    const seenTraceRoutePairs = new Set<string>();
    for (const itemIndex of indexedViaCandidates) {
      const item = this.items[itemIndex]!;
      if (item.kind !== "via" || item.exactShape?.type !== "circle") continue;
      if (
        item.traceIndex === query.ignoreTraceIndex &&
        query.ignoreRouteRange &&
        (item.routeEndIndex ?? -1) >= query.ignoreRouteRange.start &&
        (item.routeStartIndex ?? Number.POSITIVE_INFINITY) <=
          query.ignoreRouteRange.end
      ) {
        continue;
      }
      if (query.ignoreTraceIndices?.includes(item.traceIndex ?? -1)) {
        continue;
      }
      const key = `${this.copperObjectIds[itemIndex] ?? "unknown"}:${item.routeStartIndex ?? -1}`;
      if (seenTraceRoutePairs.has(key)) continue;
      seenTraceRoutePairs.add(key);
      const existingHoleDiameter =
        item.viaHoleDiameter ?? this.defaultViaHoleDiameter;
      const minimumSpacing =
        query.holeDiameter / 2 +
        existingHoleDiameter / 2 +
        this.minViaHoleEdgeToViaHoleEdgeClearance;
      if (
        Math.hypot(
          item.exactShape.center.x - query.point.x,
          item.exactShape.center.y - query.point.y,
        ) <
        minimumSpacing - 1e-9
      ) {
        violations.add(
          `indexed-via-drill:${this.getViolationObjectId(itemIndex)}`,
        );
      }
    }
    return violations;
  }

  private getViolationObjectId(itemIndex: number) {
    const item = this.items[itemIndex]!;
    const objectId = this.copperObjectIds[itemIndex]!;
    const routeRange = `${item.routeStartIndex ?? ""}-${item.routeEndIndex ?? ""}`;
    if (item.kind === "obstacle") return objectId;
    if (item.exactShape?.type === "segment") {
      const { start, end, width } = item.exactShape;
      return `${objectId}:${item.kind}:${routeRange}:${start.x},${start.y}:${end.x},${end.y}:${width}`;
    }
    if (item.exactShape?.type === "circle") {
      const { center, radius } = item.exactShape;
      // Subdividing a trace does not change its physical via.
      return `${objectId}:${item.kind}:${center.x},${center.y}:${radius}`;
    }
    if (item.exactShape?.type === "polygon") {
      return `${objectId}:${item.kind}:${routeRange}:${item.exactShape.points
        .map((point) => `${point.x},${point.y}`)
        .join(";")}`;
    }
    return `${objectId}:${item.kind}:${routeRange}:${item.minX},${item.minY},${item.maxX},${item.maxY}`;
  }

  private getLayerCollisionIndex(layer: string): LayerCollisionIndex {
    const existing = this.collisionIndexesByLayer.get(layer);
    if (existing) return existing;
    const itemIndices: number[] = [];
    for (let index = 0; index < this.items.length; index++) {
      if (this.items[index]!.layers.includes(layer)) itemIndices.push(index);
    }
    const index = itemIndices.length ? new Flatbush(itemIndices.length) : null;
    for (const itemIndex of itemIndices) {
      const item = this.items[itemIndex]!;
      index!.add(item.minX, item.minY, item.maxX, item.maxY);
    }
    index?.finish();
    const result = { index, itemIndices };
    this.collisionIndexesByLayer.set(layer, result);
    return result;
  }

  private getCollisionCandidates(query: CollisionQuery, layerScoped = false) {
    const maximumClearance = Math.max(
      this.clearance,
      this.holeClearance,
      query.isVia ? this.minPadEdgeToPadEdgeClearance : 0,
      query.obstacleClearance ?? this.clearance,
      query.sameNetObstacleClearance ?? 0,
    );
    const radius = query.width / 2 + maximumClearance;
    const queryBounds = {
      minX: Math.min(query.start.x, query.end.x) - radius,
      minY: Math.min(query.start.y, query.end.y) - radius,
      maxX: Math.max(query.start.x, query.end.x) + radius,
      maxY: Math.max(query.start.y, query.end.y) + radius,
    };
    // Boolean collision checks need only copper on the queried layer. Keep
    // the original global order for APIs that return ordered collision items.
    const layerIndex = layerScoped
      ? this.getLayerCollisionIndex(query.layer)
      : null;
    const index = layerIndex ? layerIndex.index : this.index;
    let candidates =
      index?.search(
        queryBounds.minX,
        queryBounds.minY,
        queryBounds.maxX,
        queryBounds.maxY,
      ) ?? [];
    if (layerIndex)
      candidates = candidates.map((index) => layerIndex.itemIndices[index]!);
    return {
      radius,
      candidates,
      canonicalConnectionNames: this.connectionNameResolver.canonicalize(
        query.connectionNames,
      ),
    };
  }

  private itemCollides(
    itemIndex: number,
    query: CollisionQuery,
    radius: number,
    canonicalConnectionNames: string[],
  ): boolean {
    const itemRadius = this.getItemCollisionRadius(
      itemIndex,
      query,
      canonicalConnectionNames,
    );
    return (
      itemRadius !== null &&
      this.itemGeometryCollides(this.items[itemIndex]!, query, itemRadius)
    );
  }

  private getItemCollisionRadius(
    itemIndex: number,
    query: CollisionQuery,
    canonicalConnectionNames: string[],
  ): number | null {
    const item = this.items[itemIndex]!;
    if (!item.layers.includes(query.layer)) return null;
    // Connected copper is one obstacle-free routing region. This mirrors
    // @tscircuit/checks, which exempts same-net trace/trace, trace/pad, and
    // trace/via pairs from clearance errors. Different-net copper continues
    // to participate in both overlap and margin checks.
    const itemConnectionNames = this.connectionNameSets[itemIndex]!;
    const isSameNet = canonicalConnectionNames.some((name) =>
      itemConnectionNames.has(name),
    );
    if (
      isSameNet &&
      !(
        query.blockSameNetObstacles &&
        item.kind === "obstacle" &&
        item.obstacleKind !== "via"
      )
    ) {
      return null;
    }
    if (
      item.kind === "trace" &&
      query.ignoreTraceIndices?.includes(item.traceIndex ?? -1)
    ) {
      return null;
    }
    if (
      item.kind === "trace" &&
      item.traceIndex === query.ignoreTraceIndex &&
      query.ignoreRouteRange &&
      (item.routeEndIndex ?? -1) >= query.ignoreRouteRange.start &&
      (item.routeStartIndex ?? Number.POSITIVE_INFINITY) <=
        query.ignoreRouteRange.end
    ) {
      return null;
    }
    const itemClearance =
      query.isVia &&
      (item.kind === "via" ||
        (item.kind === "obstacle" && item.obstacleKind === "via"))
        ? this.minPadEdgeToPadEdgeClearance
        : item.kind === "obstacle" &&
            item.obstacleKind === "hole" &&
            !query.isVia
          ? this.holeClearance
          : item.kind === "obstacle" && item.obstacleKind === "pad"
            ? isSameNet && query.blockSameNetObstacles
              ? (query.sameNetObstacleClearance ??
                query.obstacleClearance ??
                this.clearance)
              : (query.obstacleClearance ?? this.clearance)
            : this.clearance;
    return query.width / 2 + itemClearance;
  }

  private itemGeometryCollides(
    item: IndexedObstacle,
    query: CollisionQuery,
    itemRadius: number,
  ): boolean {
    if (item.exactShape?.type === "segment") {
      return segmentsWithinDistance(
        query.start,
        query.end,
        item.exactShape.start,
        item.exactShape.end,
        itemRadius + item.exactShape.width / 2 + 1e-9,
      );
    }
    if (item.exactShape?.type === "polygon") {
      return segmentWithinPolygonDistance(
        query.start,
        query.end,
        item.exactShape.points,
        itemRadius + 1e-9,
      );
    }
    if (item.exactShape?.type === "circle") {
      return (
        distancePointToSegment(
          item.exactShape.center,
          query.start,
          query.end,
        ) <=
        itemRadius + item.exactShape.radius + 1e-9
      );
    }
    return segmentIntersectsRect(query.start, query.end, {
      minX: item.minX - itemRadius,
      minY: item.minY - itemRadius,
      maxX: item.maxX + itemRadius,
      maxY: item.maxY + itemRadius,
    });
  }

  private itemCopperTouches(
    item: IndexedObstacle,
    query: CollisionQuery,
    queryRadius: number,
  ) {
    if (item.exactShape?.type === "segment") {
      return (
        distanceSegmentToSegment(
          query.start,
          query.end,
          item.exactShape.start,
          item.exactShape.end,
        ) <=
        queryRadius + item.exactShape.width / 2 + 1e-9
      );
    }
    if (item.exactShape?.type === "polygon") {
      return (
        distanceSegmentToPolygon(
          query.start,
          query.end,
          item.exactShape.points,
        ) <=
        queryRadius + 1e-9
      );
    }
    if (item.exactShape?.type === "circle") {
      return (
        distancePointToSegment(
          item.exactShape.center,
          query.start,
          query.end,
        ) <=
        queryRadius + item.exactShape.radius + 1e-9
      );
    }
    return segmentIntersectsRect(query.start, query.end, {
      minX: item.minX - queryRadius,
      minY: item.minY - queryRadius,
      maxX: item.maxX + queryRadius,
      maxY: item.maxY + queryRadius,
    });
  }

  private isOutsideBoard(query: CollisionQuery): boolean {
    const radius = query.width / 2 + this.boardEdgeClearance;
    return (
      Math.min(query.start.x, query.end.x) - radius < this.bounds.minX ||
      Math.max(query.start.x, query.end.x) + radius > this.bounds.maxX ||
      Math.min(query.start.y, query.end.y) - radius < this.bounds.minY ||
      Math.max(query.start.y, query.end.y) + radius > this.bounds.maxY ||
      (this.checkBoardOutlineClearance !== undefined &&
        !this.checkBoardOutlineClearance(query.start, query.end, radius))
    );
  }
}
