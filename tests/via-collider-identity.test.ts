import { expect, test } from "bun:test";
import { SpatialObstacleIndex } from "../src/SpatialObstacleIndex";
import type { SimpleRouteJson, SimplifiedPcbTrace } from "../src/types";

test("via collision identity survives subdivision but distinguishes another drill", (): void => {
  const problem: SimpleRouteJson = {
    layerCount: 2,
    minTraceWidth: 0.15,
    minViaHoleEdgeToViaHoleEdgeClearance: 0.1,
    bounds: { minX: -3, maxX: 3, minY: -3, maxY: 3 },
    connections: [],
    obstacles: [],
  };
  const trace: SimplifiedPcbTrace = {
    type: "pcb_trace",
    pcb_trace_id: "shared-barrel",
    connection_name: "supply",
    route: [
      { route_type: "wire", x: -2, y: 0, width: 0.15, layer: "top" },
      {
        route_type: "via",
        x: 0,
        y: 0,
        from_layer: "top",
        to_layer: "bottom",
        via_diameter: 0.45,
        via_hole_diameter: 0.3,
      },
      { route_type: "wire", x: 0, y: 0, width: 0.15, layer: "bottom" },
    ],
  };
  const query = {
    point: { x: 0.35, y: 0 },
    layers: ["top", "bottom"],
    padDiameter: 0.45,
    holeDiameter: 0.3,
    connectionNames: ["supply"],
  };
  const before = new SpatialObstacleIndex(problem, [trace]);
  const subdivided: SimplifiedPcbTrace = {
    ...trace,
    route: [
      trace.route[0]!,
      { route_type: "wire", x: -1, y: 0, width: 0.15, layer: "top" },
      ...trace.route.slice(1),
    ],
  };
  const after = new SpatialObstacleIndex(problem, [subdivided]);
  const baseline = before.getViaViolationSignatures(query);
  expect(baseline.size).toBe(1);
  expect(after.getViaViolationSignatures(query)).toEqual(baseline);

  const anotherDrill: SimplifiedPcbTrace = {
    ...trace,
    pcb_trace_id: "another-barrel",
    route: trace.route
      .filter((point) => point.route_type === "via")
      .map((point) => ({ ...point, x: 0.7 })),
  };
  const changed = new SpatialObstacleIndex(problem, [subdivided, anotherDrill]);
  expect(changed.getViaViolationSignatures(query).size).toBe(2);
  expect(changed.collidesVia(query)).toBe(true);
});
