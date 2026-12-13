import { expect, test } from "bun:test";
import "graphics-debug/matcher";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { getPowerTraceGraphics } from "../fixtures/getPowerTraceGraphics";
import { PowerTraceExpanderSolver } from "../src";

test("Game Boy power expansion beside an unchanged shared via", async (): Promise<void> => {
  // Exact power-stage input from autorouter #4275, with the H616 fix enabled.
  const [problem, options] = JSON.parse(
    gunzipSync(
      readFileSync(
        new URL("./fixtures/gameboy-power-expansion.json.gz", import.meta.url),
      ),
    ).toString(),
  ) as ConstructorParameters<typeof PowerTraceExpanderSolver>;
  const solver = new PowerTraceExpanderSolver(problem, options);
  solver.solve();

  expect(solver.solved).toBe(true);
  expect(solver.failed).toBe(false);
  const traces = solver.getOutput();
  for (const connectionName of ["source_net_2", "source_net_3"]) {
    const supplyTraces = traces.filter(
      (trace) => trace.connection_name === connectionName,
    );
    expect(supplyTraces.length).toBeGreaterThan(0);
    for (const trace of supplyTraces) {
      expect(
        trace.route.every(
          (point) => point.route_type !== "wire" || point.width === 0.4,
        ),
      ).toBe(true);
    }
  }
  await expect(
    getPowerTraceGraphics({
      problem: problem as Parameters<
        typeof getPowerTraceGraphics
      >[0]["problem"],
      traces: [...traces, ...(problem.fixedTraces ?? [])],
      title: "Game Boy power traces: requested width 0.40 mm",
    }),
  ).toMatchGraphicsSvg(import.meta.path);
});
