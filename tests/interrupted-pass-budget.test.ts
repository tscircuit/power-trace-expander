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

test("an interrupted pass loses the width it already validated", async () => {
  const solver = new PowerTraceExpanderSolver(
    structuredClone(simplifiedCases.narrowChannelRetreat),
  );
  solver.MAX_ITERATIONS = 10_000;
  solver.solve();

  expect(solver.solved).toBe(true);
  expect(solver.failed).toBe(false);
  expect(solver.budgetLimitedExpansion).toBe(true);
  expect(solver.connectivityRollbackCount).toBe(0);
  expect(solver.stats.discardedExpansionMutationStats).toMatchObject({
    expandedSegmentCount: 3,
  });
  expect(solver.expandedSegmentCount).toBe(0);
  expect(maximumWireWidth(solver)).toBe(0.15);
  await expect(solver.visualize()).toMatchGraphicsSvg(import.meta.path);
});
