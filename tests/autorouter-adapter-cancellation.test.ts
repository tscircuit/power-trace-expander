import { expect, test } from "bun:test";
import { centralObstacleFixture } from "../fixtures/central-obstacle";
import { SolverAutorouterAdapter } from "../src";

type MockSolver = {
  solved: boolean;
  failed: boolean;
  iterations: number;
  progress: number;
  error: string | null;
  stats: Record<string, unknown>;
  step(): void;
  solve(): void;
  preview(): Record<string, never>;
};

const createMockSolver = (
  stepsUntilSolved: number,
  onStep?: () => void,
): MockSolver => ({
  solved: false,
  failed: false,
  iterations: 0,
  progress: 0,
  error: null,
  stats: {},
  step() {
    this.iterations += 1;
    onStep?.();
    if (this.iterations >= stepsUntilSolved) this.solved = true;
  },
  solve() {
    while (!this.solved) this.step();
  },
  preview() {
    return {};
  },
});

test("SolverAutorouterAdapter honors stop(), restart, and solveSync() across progress cycles", async () => {
  let completedCalls = 0;
  const terminalSolver = createMockSolver(1);
  const terminalAdapter = new SolverAutorouterAdapter({
    input: structuredClone(centralObstacleFixture),
    solver: terminalSolver,
    getOutput: () => [],
    getPhase: () => "expand",
    onComplete: () => {
      completedCalls += 1;
    },
  });
  terminalAdapter.on("progress", () => terminalAdapter.stop());
  terminalAdapter.on("complete", () => {
    completedCalls += 1;
  });
  terminalAdapter.start();
  expect(completedCalls).toBe(0);
  expect(terminalAdapter.isRouting).toBe(false);

  const originalNow = Date.now;
  let simulatedClock = 1_000;
  Date.now = () => simulatedClock;
  try {
    let completeEvents = 0;
    let restarted = false;
    const multiCycleSolver = createMockSolver(4, () => {
      simulatedClock += 260;
    });
    const restartAdapter = new SolverAutorouterAdapter({
      input: structuredClone(centralObstacleFixture),
      solver: multiCycleSolver,
      getOutput: () => [],
      getPhase: () => "expand",
    });
    const observedSteps: number[] = [];
    restartAdapter.on("progress", (event) => {
      observedSteps.push(event.steps);
      if (!restarted) {
        restarted = true;
        restartAdapter.stop();
        restartAdapter.start();
      }
    });
    restartAdapter.on("complete", () => {
      completeEvents += 1;
    });
    restartAdapter.start();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(completeEvents).toBe(1);
    expect(observedSteps).toEqual([1, 1, 2, 3]);

    let syncCompleteCallbacks = 0;
    let strayAsyncCompleteEvents = 0;
    const queuedSolver = createMockSolver(3, () => {
      simulatedClock += 260;
    });
    const queuedAdapter = new SolverAutorouterAdapter({
      input: structuredClone(centralObstacleFixture),
      solver: queuedSolver,
      getOutput: () => [],
      getPhase: () => "expand",
      onComplete: () => {
        syncCompleteCallbacks += 1;
      },
    });
    queuedAdapter.on("complete", () => {
      strayAsyncCompleteEvents += 1;
    });
    queuedAdapter.start();
    queuedAdapter.solveSync();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(syncCompleteCallbacks).toBe(1);
    expect(strayAsyncCompleteEvents).toBe(0);
  } finally {
    Date.now = originalNow;
  }
});
