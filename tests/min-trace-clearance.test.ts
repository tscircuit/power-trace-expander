import { expect, test } from "bun:test";
import { PowerTraceExpanderSolver, SpatialObstacleIndex } from "../src";
import type { PowerTraceExpanderInput, SimplifiedPcbTrace } from "../src/types";

test("widening respects the larger wire clearance on either branch", () => {
  const wire = (x: number, y: number) => ({
    route_type: "wire" as const,
    x,
    y,
    layer: "top",
    width: 0.2,
  });
  for (const onPower of [true, false]) {
    const fixed: SimplifiedPcbTrace = {
      type: "pcb_trace",
      pcb_trace_id: "fixed",
      connection_name: "HV",
      minTraceClearance: onPower ? 0.1 : 0.5,
      route: [wire(-2, 0), wire(2, 0)],
    };
    const power: SimplifiedPcbTrace = {
      type: "pcb_trace",
      pcb_trace_id: "power",
      connection_name: "VCC",
      minTraceClearance: onPower ? 0.5 : 0.1,
      nominalTraceWidth: 0.4,
      route: [wire(-1, 0.71), wire(1, 0.71)],
    };
    const input: PowerTraceExpanderInput = {
      layerCount: 2,
      minTraceWidth: 0.2,
      minTraceToPadEdgeClearance: 0.1,
      bounds: { minX: -4, maxX: 4, minY: -3, maxY: 3 },
      obstacles: [],
      connections: [{ name: "VCC", pointsToConnect: [], nominalTraceWidth: 0.4 }],
      traces: [power],
      fixedTraces: [fixed],
    };
    const solver = new PowerTraceExpanderSolver(input, { allowNewVias: false });
    solver.solve();
    expect(solver.solved, solver.error ?? "").toBe(true);
    const points = solver.getOutput()[0]!.route;
    for (const point of points) {
      if (point.route_type !== "wire") throw new Error("Expected a wire");
      expect(point.y - point.width / 2 - 0.1).toBeGreaterThanOrEqual(0.5 - 1e-6);
    }

    const index = new SpatialObstacleIndex(input, [power], 0);
    const query = {
      start: { x: -1, y: 0.71 },
      end: { x: 1, y: 0.71 },
      layer: "top",
      width: 0.4,
      connectionNames: ["VCC"],
    };
    expect(index.collides(query)).toBe(true);
    const blocked = index.createSegmentCollisionChecker(query, input.bounds);
    expect(blocked(query.start, query.end)).toBe(true);
    expect(index.collides({ ...query, width: 0.2 })).toBe(false);
    expect(index.collides({ ...query, layer: "bottom" })).toBe(false);
    expect(index.collides({ ...query, connectionNames: ["HV"] })).toBe(false);
    expect(index.collides({ ...query, isVia: true })).toBe(false);
  }
});
