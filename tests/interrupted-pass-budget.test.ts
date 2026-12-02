import { expect, test } from "bun:test";
import "bun-match-svg";
import "graphics-debug/matcher";
import { simplifiedCases } from "../fixtures/simplified-cases";
import { PowerTraceExpanderSolver } from "../src";

const maximumWireWidth = (solver: PowerTraceExpanderSolver) =>
  Math.max(
    ...solver
      .getOutput()
      .flatMap((trace) => trace.route)
      .filter((point) => point.route_type === "wire")
      .map((point) => point.width),
  );

test("an interrupted pass keeps the width it already validated", async () => {
  const solver = new PowerTraceExpanderSolver(
    structuredClone(simplifiedCases.narrowChannelRetreat),
  );
  solver.MAX_ITERATIONS = 10_000;
  solver.solve();

  expect(solver.solved).toBe(true);
  expect(solver.failed).toBe(false);
  expect(solver.budgetLimitedExpansion).toBe(true);
  expect(solver.connectivityRollbackCount).toBe(0);
  expect(solver.stats.discardedExpansionMutationStats).toBeNull();
  expect(solver.expandedSegmentCount).toBe(3);
  expect(maximumWireWidth(solver)).toBe(0.8);
  await expect(solver.visualize()).toMatchGraphicsSvg(import.meta.path);
});
