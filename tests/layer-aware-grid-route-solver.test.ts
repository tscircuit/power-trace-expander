import { describe, expect, test } from "bun:test";
import { LayerAwareGridRouteSolver } from "../src/LayerAwareGridRouteSolver";
import { SpatialObstacleIndex } from "../src/SpatialObstacleIndex";
import type { SimpleRouteJson } from "../src/types";

describe("LayerAwareGridRouteSolver", () => {
  test("does not collapse collinear overlapping start/end neck segments into zero-width wires", () => {
    const srj: SimpleRouteJson = {
      layerCount: 2,
      minTraceWidth: 0.15,
      minViaDiameter: 0.5,
      defaultObstacleMargin: 0.1,
      bounds: { minX: -2, maxX: 4, minY: -2, maxY: 2 },
      obstacles: [
        {
          type: "rect",
          layers: ["top"],
          center: { x: 0.5, y: 0.45 },
          width: 0.2,
          height: 0.2,
          connectedTo: ["other_net"],
        },
        {
          type: "rect",
          layers: ["top"],
          center: { x: 0.5, y: -0.45 },
          width: 0.2,
          height: 0.2,
          connectedTo: ["other_net"],
        },
      ],
      connections: [],
      traces: [],
    };
    const obstacleIndex = new SpatialObstacleIndex(srj, []);

    for (const neckPenaltyExponent of [1, 2]) {
      const solver = new LayerAwareGridRouteSolver({
        start: { x: 0, y: 0 },
        end: { x: 1.0, y: 0 },
        startLayers: ["top"],
        endLayers: ["top"],
        originalStartLayer: "top",
        originalEndLayer: "top",
        layers: ["top", "bottom"],
        bounds: srj.bounds,
        traceWidth: 0.6,
        startNeckWidth: 0.2,
        endNeckWidth: 0.2,
        maxStartNeckLength: 0.6,
        maxEndNeckLength: 0.6,
        neckPenaltyExponent,
        viaDiameter: 0.5,
        viaHoleDiameter: 0.3,
        viaCost: 10,
        minViaCount: 0,
        maxViaCount: 0,
        gridSize: 0.25,
        gridOffset: { x: 0, y: 0 },
        searchPadding: 0.5,
        obstacleIndex,
        connectionNames: ["power_net"],
        ignoreTraceIndex: -1,
        ignoreRouteRange: { start: 0, end: 0 },
        softTraceIndices: [],
        fixedVias: [],
      });

      solver.solve();
      expect(solver.solved).toBe(true);
      const output = solver.getOutput();
      expect(output).not.toBeNull();
      const wires = output!.route.filter((pt) => pt.route_type === "wire");
      expect(wires.length).toBeGreaterThanOrEqual(3);
      for (const wire of wires) {
        expect(wire.width).toBeGreaterThanOrEqual(0.2);
      }
      for (let i = 0; i < wires.length - 1; i++) {
        const a = wires[i]!;
        const b = wires[i + 1]!;
        expect(
          obstacleIndex.collides({
            start: a,
            end: b,
            layer: a.layer,
            width: Math.max(a.width, b.width),
            connectionNames: ["power_net"],
            ignoreTraceIndex: -1,
          }),
        ).toBe(false);
      }
    }
  });

  test("preserves valid searchBounds on narrow boards and for near-edge necked endpoints", () => {
    const srj: SimpleRouteJson = {
      layerCount: 2,
      minTraceWidth: 0.15,
      minViaDiameter: 0.6,
      defaultObstacleMargin: 0.25,
      bounds: { minX: 0, maxX: 6, minY: 0, maxY: 1.0 },
      obstacles: [],
      connections: [],
      traces: [],
    };
    const obstacleIndex = new SpatialObstacleIndex(srj, []);

    const solver = new LayerAwareGridRouteSolver({
      start: { x: 0.35, y: 0.5 },
      end: { x: 2.0, y: 0.5 },
      startLayers: ["top"],
      endLayers: ["top"],
      originalStartLayer: "top",
      originalEndLayer: "top",
      layers: ["top", "bottom"],
      bounds: srj.bounds,
      traceWidth: 0.6,
      startNeckWidth: 0.2,
      endNeckWidth: 0.2,
      maxStartNeckLength: 0.8,
      maxEndNeckLength: 0.8,
      neckPenaltyExponent: 1,
      viaDiameter: 0.6,
      viaHoleDiameter: 0.3,
      viaCost: 10,
      minViaCount: 0,
      maxViaCount: 0,
      gridSize: 0.25,
      gridOffset: { x: 0, y: 0 },
      searchPadding: 0.5,
      obstacleIndex,
      connectionNames: ["power_net"],
      ignoreTraceIndex: -1,
      ignoreRouteRange: { start: 0, end: 0 },
      softTraceIndices: [],
      fixedVias: [],
    });

    // Search bounds must include both endpoints and remain properly ordered (not collapsed/inverted).
    expect(solver.searchBounds.minX).toBeLessThanOrEqual(0.35);
    expect(solver.searchBounds.maxX).toBeGreaterThanOrEqual(2.0);
    expect(solver.searchBounds.minY).toBeLessThanOrEqual(0.5);
    expect(solver.searchBounds.maxY).toBeGreaterThanOrEqual(0.5);
  });
});
