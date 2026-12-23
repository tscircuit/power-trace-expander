import { expect, test } from "bun:test";
import { ConnectionNameResolver } from "../src/ConnectionNameResolver";
import { SpatialObstacleIndex } from "../src/SpatialObstacleIndex";
import type {
  PowerTraceExpanderInput,
  SimplifiedPcbTrace,
  ViaRoutePoint,
  WireRoutePoint,
} from "../src/types";

const createTrace = (name: string, y: number): SimplifiedPcbTrace => ({
  type: "pcb_trace",
  pcb_trace_id: name,
  connection_name: name,
  route: [
    { route_type: "wire", x: -4, y, width: 0.2, layer: "top" },
    { route_type: "wire", x: 0, y, width: 0.2, layer: "top" },
    { route_type: "via", x: 0, y, from_layer: "top", to_layer: "bottom" },
    { route_type: "wire", x: 0, y, width: 0.2, layer: "bottom" },
    { route_type: "wire", x: 4, y, width: 0.2, layer: "bottom" },
  ],
});

test("a rebuilt index reuses unchanged traces and matches a new index", () => {
  const input: PowerTraceExpanderInput = {
    bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
    layerCount: 2,
    minTraceWidth: 0.2,
    connections: [],
    obstacles: [],
    // Same copper as the first routed trace, which has the same index.
    fixedTraces: [createTrace("net0", -2)],
  };
  const traces = [-2, 0, 2].map((y, index) => createTrace(`net${index}`, y));
  const resolver = new ConnectionNameResolver(input, traces);
  const edited = traces[1]!;
  const wire = edited.route[0] as WireRoutePoint;
  const via = edited.route[2] as ViaRoutePoint;

  let dynamicTraceIndex = 0;
  const build = (
    useDirectionIndependentTraceClearances: boolean,
    previousIndex?: SpatialObstacleIndex,
  ): SpatialObstacleIndex =>
    new SpatialObstacleIndex(input, traces, dynamicTraceIndex, [], resolver, {
      useDirectionIndependentTraceClearances,
      previousIndex,
    });

  // The two clearance modes describe the same copper with different segments.
  let index = build(true, build(false));
  expect(index.items).toEqual(build(true).items);

  const untouched = index.items.filter((item) => item.traceIndex === 2);
  // Solvers edit routes in place, so every edit must be noticed.
  const edits: Array<() => void> = [
    () => (dynamicTraceIndex = 1),
    () => (dynamicTraceIndex = 0),
    () => (wire.width = 0.6),
    () => (edited.route_thickness_mode = "interpolated"),
    () => (wire.start_width = 0.7),
    () => (wire.end_width = 0.8),
    () => (wire.x = -3),
    () => (wire.y = 0.5),
    () => (via.x = 0.1),
    () => (via.y = 0.1),
    () => (via.via_diameter = 0.9),
    () => (via.via_hole_diameter = 0.4),
    () => (wire.layer = "bottom"),
    () => edited.route.splice(1, 1),
    () => edited.route.push({ ...wire, x: 4, y: 1 }),
    () => (edited.connectsTo = ["net2"]),
    () => (edited.connectsTo = ["net0"]),
  ];
  for (const edit of edits) {
    edit();
    index = build(true, index);
    expect(index.items).toEqual(build(true).items);
    const reused = index.items.filter((item) => item.traceIndex === 2);
    expect(reused.every((item, i) => item === untouched[i])).toBe(true);
  }
});
