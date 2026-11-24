// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _resetAllTestHooks } from "../src/extension.js";
import { runRegexTests } from "../src/regex-runner.js";
import { getCall, getRun } from "../src/run-registry.js";
import {
  createDispatchHarness,
  type DispatchHarness,
  EXIT_CODE_SUCCESS,
  finishChild,
  injectEmptyModelConfig,
  setTestSettings,
  waitForProcs,
} from "./test-helpers.js";

const NO_STDIN = false;
const NO_SIGNAL: AbortSignal | undefined = undefined;
const NO_UPDATES: Parameters<ToolDefinition["execute"]>[3] = undefined;
const AGENTS = [{ name: "worker" }];
/** Long enough that only the shutdown (not the timer) can end the in-flight search. */
const SEARCH_TIMEOUT_MS = 30_000;
const SLOW_INPUT = `${"a".repeat(2000)}!`;
const CATASTROPHIC = /(a+)+$/;
const WORKER_SHUTDOWN_MESSAGE = "Regex search was stopped (the session shut down). Re-run the query after reload.";

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
};

describe("background runs across session lifecycle", () => {
  let h: DispatchHarness;

  const start = (harness: DispatchHarness, reason: string) =>
    harness.emitter.emit("session_start", { type: "session_start", reason }, harness.ctx);
  const shutdown = (harness: DispatchHarness, reason: string) =>
    harness.emitter.emit("session_shutdown", { type: "session_shutdown", reason });
  const dispatch = (harness: DispatchHarness, task: string) =>
    (harness.tools.get("subagent") as ToolDefinition).execute(
      "id",
      { agent: "worker", task },
      NO_SIGNAL,
      NO_UPDATES,
      harness.ctx,
    );

  beforeEach(() => {
    _resetAllTestHooks();
    setTestSettings({ backgroundSubagents: true, spawnMode: "json" });
    injectEmptyModelConfig();
    h = createDispatchHarness(AGENTS, NO_STDIN);
    start(h, "startup");
  });

  afterEach(() => _resetAllTestHooks());

  it("/reload keeps the run going and the next activation delivers its report", async () => {
    await dispatch(h, "a");
    await waitForProcs(h.procs, 1);
    shutdown(h, "reload");
    expect(h.procs[0].kill).not.toHaveBeenCalled();

    // The re-evaluated extension wires again against a fresh pi.
    const next = createDispatchHarness(AGENTS, NO_STDIN);
    finishChild(h.procs[0], "done after reload", EXIT_CODE_SUCCESS);
    await settle();
    expect(h.pi.sendMessage).not.toHaveBeenCalled(); // no session bound during the gap
    expect(next.pi.sendMessage).not.toHaveBeenCalled();

    start(next, "reload");
    expect(next.pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(next.pi.sendMessage.mock.calls[0][0].content[0].text).toContain("done after reload");
    expect(getRun("s1")?.status).toBe("completed"); // still visible to the new activation
  });

  it.each([
    "new",
    "resume",
    "fork",
    "quit",
  ])("%s stops active runs, never reports them, and resets ids", async (reason) => {
    await dispatch(h, "a");
    await waitForProcs(h.procs, 1);
    shutdown(h, reason);
    expect(h.procs[0].kill).toHaveBeenCalledWith("SIGTERM");
    expect(getRun("s1")).toBeUndefined();
    expect(getCall("c1")).toBeUndefined();

    h.procs[0].emit("close", 143);
    const next = createDispatchHarness(AGENTS, NO_STDIN);
    start(next, reason);
    await settle();
    expect(h.pi.sendMessage).not.toHaveBeenCalled();
    expect(next.pi.sendMessage).not.toHaveBeenCalled();

    await dispatch(next, "b");
    expect(getCall("c1")).toBeDefined(); // the next session's ids start over
    expect(getRun("s1")?.task).toBe("b");
  });

  it.each(["reload", "quit"])("session shutdown (%s) ends an in-flight regex search", async (reason) => {
    const inFlight = runRegexTests(CATASTROPHIC, [SLOW_INPUT], SEARCH_TIMEOUT_MS);
    shutdown(h, reason);
    const res = await inFlight;
    expect("error" in res).toBe(true);
    if ("error" in res) expect(res.error).toBe(WORKER_SHUTDOWN_MESSAGE);
  });
});
