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
  it("shows running, and queued only when something waits", () => {
    expect(activityLine({ running: 5, queued: 1 }, mockTheme)).toBe("subagents: ▶ 5 · ○ 1 · alt+a");
    expect(activityLine({ running: 2, queued: 0 }, mockTheme)).toBe("subagents: ▶ 2 · alt+a");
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

  it("appears while subagents run or wait, and disappears when they are done", async () => {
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
    expect(shown()).toBe("subagents: ▶ 1 · alt+a");

    finishChild(h.procs[1], "b", EXIT_CODE_SUCCESS);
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
