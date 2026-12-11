import { expect, test } from "bun:test";
import { createBoardOutlineClearanceChecker } from "../src/geometry";

test("a trace may touch the requested clearance but may not enter it", () => {
  // The vertical edge at x=2 is inside the board's rectangular bounds.
  const clear = createBoardOutlineClearanceChecker([
    { x: 0, y: 0 },
    { x: 6, y: 0 },
    { x: 6, y: 6 },
    { x: 4, y: 6 },
    { x: 4, y: 2 },
    { x: 2, y: 2 },
    { x: 2, y: 6 },
    { x: 0, y: 6 },
  ]);
  const radius = 0.25;
  for (const [offset, expected] of [
    [-1e-10, true],
    [0, true],
    [1e-10, false],
  ] as const) {
    const x = 2 - radius + offset;
    expect(clear({ x, y: 3 }, { x, y: 5 }, radius)).toBe(expected);
  }
});
