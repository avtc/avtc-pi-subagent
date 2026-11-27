// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// A finished run shows one line in the list — the header of its compact render. With a hundred
// runs in a session that line must cost a header, not a whole compact render, and must not be
// computed again on every frame while nothing changes.

import { initTheme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPanelActions } from "../src/panel-actions.js";
import { createPlaceholderResult, pushToolEvent } from "../src/progress-tracking.js";
import * as rendering from "../src/rendering.js";
import { CHILD_DEPTH, DEFAULT_PARENT_PREFIX, renderCompactAgentProgress } from "../src/rendering.js";
import {
  _resetRunRegistry,
  createCall,
  createRun,
  moveRunToCall,
  type RunStatus,
  type SubagentRun,
} from "../src/run-registry.js";
import { displayResult, finishedRunLine, SubagentsPanel } from "../src/subagents-panel.js";
import type { TranscriptView } from "../src/transcript-view.js";
import type { ThemeLike } from "../src/types.js";
import { mockTheme } from "./test-helpers.js";

const WIDTH = 120;
const ROW_WIDTH = 114;
const NARROW_WIDTH = 60;
const ROWS = 40;
const START_MS = 1_000_000;
const RUN_MS = 65_000;
const NO_CWD: string | undefined = undefined;
const NO_MODEL_REQUEST: undefined = undefined;
const TOOLS_OF_A_RUN = 12;
const TASK = "Review the panel render path and report where the time goes";
const PAGE_DOWN = "\x1b[6~";
const MANY_RUNS = 150;
const PAGE_PRESS_LIMIT = 400;
const STATUS_BY_REMAINDER: readonly RunStatus[] = ["completed", "failed", "stopped"];

function seedRun(status: RunStatus, endTime: number | undefined, task: string): SubagentRun {
  const call = createCall("single", true);
  const run = createRun(call, {
    agent: "worker",
    task,
    cwd: NO_CWD,
    sessionFile: `C:\\sessions\\${status}-${task.length}.jsonl`,
    isFork: false,
    model: "zai-proxy/glm-5.3",
    modelIgnored: NO_MODEL_REQUEST,
  });
  const result = createPlaceholderResult({
    agent: "worker",
    task,
    model: "zai-proxy/glm-5.3",
    startTime: START_MS,
    endTime,
    progressOverrides: {
      status: status === "queued" ? "pending" : status,
      error: status === "failed" ? "tests failed" : undefined,
    },
  });
  for (let t = 0; t < TOOLS_OF_A_RUN; t++) {
    pushToolEvent(result.progress, {
      tool: "read",
      args: `{"path":"src/file${t}.ts"}`,
      toolCallId: `t${t}`,
      status: "done",
    });
  }
  result.output = `${"All good. ".repeat(40)}\nsecond line`;
  result.progress.lastMessage = "last message line";
  run.started = status !== "skipped";
  run.status = status;
  run.result = status === "skipped" ? undefined : result;
  call.state = status === "running" || status === "queued" ? "active" : "finished";
  return run;
}

/** The whole compact render of `run`, as the list used to draw every finished run. */
function fullRender(run: SubagentRun, theme: ThemeLike, isLast: boolean, width: number): readonly string[] {
  return renderCompactAgentProgress(
    displayResult(run),
    theme,
    CHILD_DEPTH,
    isLast,
    DEFAULT_PARENT_PREFIX,
    width,
  ).render(width);
}

describe("subagents panel: finished runs in the list", () => {
  let panel: SubagentsPanel | undefined;
  const open = (): SubagentsPanel => {
    const tui = { requestRender: vi.fn(), terminal: { rows: ROWS, columns: WIDTH } } as unknown as TUI;
    const actions = createPanelActions(() => {
      throw new Error("not used here");
    });
    return new SubagentsPanel(tui, mockTheme, {} as unknown as TranscriptView, actions, () => {});
  };

  beforeAll(() => initTheme("dark", false));
  beforeEach(() => _resetRunRegistry());
  afterEach(() => {
    vi.restoreAllMocks();
    panel?.dispose();
    panel = undefined;
  });

  describe.each([true, false])("finishedRunLine (last row of its call: %s)", (isLast) => {
    it.each([
      ["completed"],
      ["failed"],
      ["stopped"],
    ] as const)("is the first line of the whole compact render of a %s run", (status) => {
      const run = seedRun(status, START_MS + RUN_MS, TASK);
      for (const width of [ROW_WIDTH, NARROW_WIDTH]) {
        expect(fullRender(run, mockTheme, isLast, width).length).toBeGreaterThan(1);
        expect(finishedRunLine(run, mockTheme, isLast, width)).toBe(fullRender(run, mockTheme, isLast, width)[0]);
      }
    });

    it("is the first line of the whole compact render of a run that never started", () => {
      const run = seedRun("skipped", undefined, TASK);
      expect(finishedRunLine(run, mockTheme, isLast, ROW_WIDTH)).toBe(fullRender(run, mockTheme, isLast, ROW_WIDTH)[0]);
    });
  });

  it("draws a finished run as a header only, and draws it again only when something changed", () => {
    const finished = [
      seedRun("completed", START_MS + RUN_MS, TASK),
      seedRun("failed", START_MS + RUN_MS, "Fix the failing tests"),
      seedRun("stopped", START_MS + RUN_MS, "Stop early"),
    ];
    seedRun("running", undefined, "Still working");
    const headers = vi.spyOn(rendering, "compactHeaderLine");
    const whole = vi.spyOn(rendering, "renderCompactAgentProgress");
    panel = open();

    panel.render(WIDTH);
    expect(whole).toHaveBeenCalledTimes(1); // the running run alone
    expect(headers).toHaveBeenCalledTimes(finished.length); // one header per finished run

    panel.render(WIDTH); // the one-second tick
    panel.handleInput("\x1b[B");
    panel.render(WIDTH); // a key press
    expect(whole).toHaveBeenCalledTimes(3);
    expect(headers).toHaveBeenCalledTimes(finished.length); // the finished runs were kept

    panel.render(WIDTH + 10); // the terminal was resized
    expect(headers).toHaveBeenCalledTimes(2 * finished.length);

    seedRun("completed", START_MS + RUN_MS, "One more"); // a registry change
    panel.render(WIDTH + 10);
    expect(headers).toHaveBeenCalledTimes(3 * finished.length + 1);
  });

  it("draws a finished run without an end time on every frame (its elapsed time still moves)", () => {
    seedRun("stopped", undefined, TASK);
    const headers = vi.spyOn(rendering, "compactHeaderLine");
    panel = open();
    panel.render(WIDTH);
    expect(headers).toHaveBeenCalledTimes(1);
    panel.render(WIDTH);
    expect(headers).toHaveBeenCalledTimes(2);
  });

  it("a continued run is drawn in full again instead of its kept finished line", () => {
    const run = seedRun("completed", START_MS + RUN_MS, TASK);
    const whole = vi.spyOn(rendering, "renderCompactAgentProgress");
    panel = open();
    panel.render(WIDTH);
    expect(whole).not.toHaveBeenCalled(); // finished: a header only

    moveRunToCall(run, createCall("single", true), "zai-proxy/glm-5.3", NO_MODEL_REQUEST);
    const lines = panel.render(WIDTH);
    expect(whole).toHaveBeenCalledTimes(1);
    expect(lines.some((line) => line.includes("worker s1") && line.includes("queued"))).toBe(true);
  });

  it("PgDn reaches the last run of a session with a hundred and fifty finished runs", () => {
    for (let i = 0; i < MANY_RUNS; i++) {
      seedRun(STATUS_BY_REMAINDER[i % STATUS_BY_REMAINDER.length], START_MS + RUN_MS + i, `task ${i}`);
    }
    panel = open();
    const selectedRow = () => {
      const rows = panel?.render(WIDTH) ?? [];
      const index = rows.findIndex((line) => line.includes("› "));
      return { index, line: rows[index] ?? "", below: rows.slice(index + 1) };
    };

    let presses = 0;
    let last = selectedRow();
    while (presses < PAGE_PRESS_LIMIT) {
      panel?.handleInput(PAGE_DOWN);
      const now = selectedRow();
      if (now.index === last.index && now.line === last.line) break;
      last = now;
      presses++;
    }

    expect(presses).toBeLessThan(PAGE_PRESS_LIMIT);
    expect(last.line).toContain("worker s1 "); // the oldest run closes the list
    expect(last.below.some((line) => line.includes("worker"))).toBe(false);
  });
});
