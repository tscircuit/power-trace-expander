import { expect, test } from "bun:test";
import { distancePointToSegment } from "../src/geometry";
import { LocalTraceInflationSolver } from "../src/LocalTraceInflationSolver";
import type { SimpleRouteJson, SimplifiedPcbTrace } from "../src/types";

const wire = (x: number, y: number, width: number) => ({
  route_type: "wire" as const,
  x,
  y,
  width,
  layer: "top" as const,
});

const createProblem = (): SimpleRouteJson => ({
  layerCount: 2,
  minTraceWidth: 0.15,
  nominalTraceWidth: 0.8,
  defaultObstacleMargin: 0.15,
  minTraceToPadEdgeClearance: 0.15,
  bounds: { minX: -6, maxX: 6, minY: -3, maxY: 3 },
  obstacles: [
    {
      type: "rect",
      obstacleId: "foreign-via",
      center: { x: 1, y: -1.345 },
      width: 0.3,
      height: 0.3,
      layers: ["top", "bottom"],
      connectedTo: ["pcb_via_1", "OTHER"],
    },
  ],
  connections: [
    {
      name: "POWER",
      nominalTraceWidth: 0.8,
      pointsToConnect: [
        { x: -3, y: 0, layer: "top" },
        { x: -2, y: 0, layer: "top" },
      ],
    },
    {
      name: "SIGNAL",
      nominalTraceWidth: 0.15,
      pointsToConnect: [
        { x: -5, y: 1, layer: "top" },
        { x: 2, y: -1, layer: "top" },
      ],
    },
  ],
  traces: [
    {
      type: "pcb_trace",
      pcb_trace_id: "power",
      connection_name: "POWER",
      route: [wire(-3, 0, 0.8), wire(-2, 0, 0.8)],
    } as SimplifiedPcbTrace,
    {
      type: "pcb_trace",
      pcb_trace_id: "signal",
      connection_name: "SIGNAL",
      route: [wire(-5, 1, 0.4), wire(0, -1, 0.15), wire(2, -1, 0.15)],
    } as SimplifiedPcbTrace,
  ],
});

test("inflation widens a shared anchor into a foreign via", (): void => {
  const problem = createProblem();
  const solver = new LocalTraceInflationSolver({
    simpleRouteJson: problem,
    traces: problem.traces!,
    powerTraceIndex: 0,
    nominalPowerWidth: 0.8,
    corridor: [
      {
        start: { x: -3, y: 0 },
        end: { x: -2, y: 0 },
        layer: "top",
        width: 0.8,
      },
    ],
    maxRerouteLength: 20,
  });

  solver.solve();

  expect(solver.solved).toBe(true);
  const output = solver.getOutput()!;
  expect(output.strategy).toBe("elastic");
  expect(output.pushedTraceIndex).toBe(1);
  expect(output.replacedRange).toEqual({ startIndex: 0, endIndex: 1 });

  const route = output.traces[1]!.route;
  const anchor = route[2]!;
  const nextPoint = route[3]!;
  if (anchor.route_type !== "wire" || nextPoint.route_type !== "wire") {
    throw new Error("Expected wire points");
  }

  expect(anchor.x).toBe(0);
  expect(anchor.y).toBe(-1);
  expect(anchor.width).toBe(0.4);
  expect(nextPoint.width).toBe(0.15);

  const via = problem.obstacles[0]!;
  const gap =
    distancePointToSegment(via.center, anchor, nextPoint) -
    via.width / 2 -
    anchor.width / 2;
  expect(gap).toBeLessThan(0.1);
  expect(gap).toBeCloseTo(-0.005, 5);
});
