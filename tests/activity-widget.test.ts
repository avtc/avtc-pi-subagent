// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Text } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLine } from "../src/activity-widget.js";
import { _resetAllTestHooks } from "../src/extension.js";
import {
  createDispatchHarness,
  type DispatchHarness,
  EXIT_CODE_SUCCESS,
  finishChild,
  injectEmptyModelConfig,
  mockTheme,
  setTestSettings,
  waitForProcs,
} from "./test-helpers.js";

const NO_STDIN = false;
const NO_SIGNAL: AbortSignal | undefined = undefined;
const NO_UPDATES: Parameters<ToolDefinition["execute"]>[3] = undefined;

/** Let the widget's coalescing timer fire. */
const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 10));
};

describe("activityLine", () => {
  const line = (running: number, queued: number, finished: number) =>
    activityLine({ running, queued, finished, any: true }, mockTheme);

  it("shows each count only when non-zero", () => {
    expect(line(5, 1, 3)).toBe("subagents: ▶ 5 · ○ 1 · ✓ 3 · alt+a");
    expect(line(2, 0, 0)).toBe("subagents: ▶ 2 · alt+a");
    expect(line(0, 0, 3)).toBe("subagents: ✓ 3 · alt+a"); // idle
    expect(line(0, 0, 0)).toBe("subagents: alt+a"); // e.g. only skipped chain steps
  });

  it("highlights only the running count, so an idle line is all dim", () => {
    const tagged = { fg: (color: string, text: string) => `<${color}>${text}`, bold: (t: string) => t };
    const idle = activityLine({ running: 0, queued: 0, finished: 3, any: true }, tagged);
    expect(idle).not.toContain("<accent>");
    expect(activityLine({ running: 1, queued: 0, finished: 3, any: true }, tagged)).toContain("<accent>▶ 1");
  });
});

describe("activity widget", () => {
  let h: DispatchHarness;
  const setWidget = vi.fn();

  /** The text the widget currently shows (undefined when cleared). */
  const shown = (): string | undefined => {
    const last = setWidget.mock.calls[setWidget.mock.calls.length - 1];
    const factory = last?.[1] as ((tui: unknown, theme: typeof mockTheme) => Text) | undefined;
    return factory ? (factory({}, mockTheme) as unknown as { text: string }).text : undefined;
  };

  const startSession = (mode: string) =>
    h.emitter.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      { ...h.ctx, mode, ui: { setWidget } },
    );

  beforeEach(() => {
    _resetAllTestHooks();
    setWidget.mockReset();
    setTestSettings({ backgroundSubagents: true, spawnMode: "json", subagentConcurrency: 1 });
    injectEmptyModelConfig();
    h = createDispatchHarness([{ name: "worker" }], NO_STDIN);
  });

  afterEach(() => {
    h.emitter.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
    _resetAllTestHooks();
  });

  it("counts running, queued, and finished subagents; stays (idle) once they are all done", async () => {
    startSession("tui");
    const tool = h.tools.get("subagent") as ToolDefinition;
    const tasks = [
      { agent: "worker", task: "a" },
      { agent: "worker", task: "b" },
    ];
    await tool.execute("id", { tasks }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 1);
    await settle();
    expect(shown()).toBe("subagents: ▶ 1 · ○ 1 · alt+a");

    finishChild(h.procs[0], "a", EXIT_CODE_SUCCESS);
    await waitForProcs(h.procs, 2);
    await settle();
    expect(shown()).toBe("subagents: ▶ 1 · ✓ 1 · alt+a");

    finishChild(h.procs[1], "b", EXIT_CODE_SUCCESS);
    await settle();
    expect(shown()).toBe("subagents: ✓ 2 · alt+a");
  });

  it("is not shown in a session without subagents", async () => {
    startSession("tui");
    await settle();
    expect(setWidget).toHaveBeenLastCalledWith("subagents", undefined, { placement: "aboveEditor" });
  });

  it("is not used outside the terminal UI", async () => {
    startSession("rpc");
    const tool = h.tools.get("subagent") as ToolDefinition;
    await tool.execute("id", { agent: "worker", task: "a" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 1);
    await settle();
    expect(setWidget).not.toHaveBeenCalled();
    finishChild(h.procs[0], "a", EXIT_CODE_SUCCESS);
    await settle();
  });
});
