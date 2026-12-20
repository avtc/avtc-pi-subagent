// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ChildProcess } from "node:child_process";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConcurrencyGate } from "../src/concurrency.js";
import { _resetAllTestHooks, _setSpawn } from "../src/extension.js";
import { ProcessRegistry } from "../src/lifecycle.js";
import { NO_STEP, type RunSingleAgentOptions, runSingleAgent, withQueuedMessages } from "../src/process-runner.js";
import { getRun } from "../src/run-registry.js";
import {
  assistantEnd,
  createDispatchHarness,
  createFakeProcess,
  type DispatchHarness,
  EXIT_CODE_SUCCESS,
  emitChildEvents,
  injectEmptyModelConfig,
  setTestSettings,
} from "./test-helpers.js";

const WITH_STDIN = true;
const NO_STDIN = false;
const NO_SIGNAL: AbortSignal | undefined = undefined;
const NO_UPDATES: Parameters<ToolDefinition["execute"]>[3] = undefined;
const QUEUED_HEADER = "\n\nMessages sent while this task was waiting to start (oldest first):\n\n";
/** RPC done-detection settle window (process-runner). */
const SETTLE_MS = 2_000;

type MockStdin = { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
const stdinOf = (proc: ChildProcess) => proc.stdin as unknown as MockStdin;

/** JSON commands written to a fake child's stdin. */
const stdinCommands = (proc: ChildProcess) =>
  stdinOf(proc).write.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

describe("resuming an existing session", () => {
  beforeEach(() => {
    _resetAllTestHooks();
    setTestSettings({ spawnMode: "json" });
  });
  afterEach(() => _resetAllTestHooks());

  const runWith = async (options: RunSingleAgentOptions): Promise<string[]> => {
    let args: string[] = [];
    const proc = createFakeProcess();
    _setSpawn(((_cmd: string, a: string[]) => {
      args = a;
      return proc;
    }) as unknown as Parameters<typeof _setSpawn>[0]);
    const agents = [{ name: "worker", description: "w", filePath: "/tmp/worker.md", systemPrompt: "prompt" }];
    const pending = runSingleAgent(
      process.cwd(),
      agents,
      "worker",
      "the task",
      undefined,
      NO_STEP,
      NO_SIGNAL,
      undefined,
      (results) => ({ mode: "single", projectAgentsDir: null, results }),
      new ProcessRegistry(),
      new ConcurrencyGate(() => 1),
      "run-1",
      options,
    );
    for (let i = 0; i < 50 && args.length === 0; i++) await new Promise((r) => setTimeout(r, 1));
    proc.emit("close", EXIT_CODE_SUCCESS);
    await pending;
    return args;
  };

  it("sends the message verbatim instead of the task prompt, into the given session", async () => {
    const args = await runWith({ sessionFile: "/sessions/s1.jsonl", message: "Please also add tests." });
    expect(args).toContain("Please also add tests.");
    expect(args.some((a) => a.startsWith("Task:"))).toBe(false);
    expect(args[args.indexOf("--session") + 1]).toBe("/sessions/s1.jsonl");
    expect(args).toContain("--append-system-prompt"); // a fresh session still gets its system prompt
  });

  it("a resumed fork session keeps fork handling (no system prompt file) and uses the message", async () => {
    const args = await runWith({ sessionFile: "/sessions/fork.jsonl", isFork: true, message: "Continue." });
    expect(args).toContain("Continue.");
    expect(args).not.toContain("--append-system-prompt");
  });

  it("messages sent while the run waited follow its first prompt: resume message or fork instruction", async () => {
    const resumed = await runWith({
      sessionFile: "/sessions/s1.jsonl",
      message: "Continue.",
      takeQueuedMessages: () => ["also docs"],
    });
    expect(resumed).toContain(`Continue.${QUEUED_HEADER}also docs`);

    const forked = await runWith({ forkSessionFile: "/sessions/fork.jsonl", takeQueuedMessages: () => ["a", "b"] });
    const instruction = forked.find((a) => a.endsWith(`${QUEUED_HEADER}a\n\nb`));
    expect(instruction).toContain("the task"); // the fork instruction carries the task, then the messages
  });

  it("without queued messages the first prompt is unchanged", () => {
    expect(withQueuedMessages("Task: t", [])).toBe("Task: t");
  });
});

describe("run control (steer / follow-up / stop) and final answer", () => {
  let h: DispatchHarness;
  let tool: ToolDefinition;

  /** Advance fake timers until `n` children were spawned. */
  const spawned = async (n: number) => {
    for (let i = 0; i < 200 && h.procs.length < n; i++) await vi.advanceTimersByTimeAsync(1);
    expect(h.procs.length).toBeGreaterThanOrEqual(n);
  };

  const setup = (spawnMode: "json" | "rpc", withStdin: boolean) => {
    setTestSettings({ spawnMode });
    h = createDispatchHarness([{ name: "worker" }], withStdin);
    tool = h.tools.get("subagent") as ToolDefinition;
  };

  beforeEach(() => {
    _resetAllTestHooks();
    injectEmptyModelConfig();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetAllTestHooks();
  });

  it("RPC steer: sent as a steer prompt; a queued disposition lets the child settle normally", async () => {
    setup("rpc", WITH_STDIN);
    const pending = tool.execute("id", { agent: "worker", task: "t" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await spawned(1);
    const proc = h.procs[0];
    emitChildEvents(proc, [{ type: "agent_start" }]);

    const handle = getRun("s1")?.handle;
    expect(handle?.steer("change course")).toBe(true);
    const steer = stdinCommands(proc).find((c) => c.streamingBehavior === "steer");
    expect(steer).toMatchObject({ type: "prompt", message: "change course" });

    // The steer joined the running turn: no new agent_start will follow.
    emitChildEvents(proc, [
      { type: "response", command: "prompt", id: steer?.id, success: true, data: { disposition: "queued" } },
      assistantEnd("final answer"),
      { type: "agent_end" },
    ]);
    await vi.advanceTimersByTimeAsync(SETTLE_MS + 100);
    expect(stdinOf(proc).end).toHaveBeenCalled(); // settled → graceful close

    proc.emit("close", EXIT_CODE_SUCCESS);
    const result = await pending;
    const r = (result.details as { results: Array<{ finalAnswer?: string }> }).results[0];
    expect(r.finalAnswer).toBe("final answer");
  });

  it("RPC follow-up is sent as a followUp prompt", async () => {
    setup("rpc", WITH_STDIN);
    const pending = tool.execute("id", { agent: "worker", task: "t" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await spawned(1);
    expect(getRun("s1")?.handle?.followUp("and then this")).toBe(true);
    expect(
      stdinCommands(h.procs[0]).some((c) => c.streamingBehavior === "followUp" && c.message === "and then this"),
    ).toBe(true);
    h.procs[0].emit("close", EXIT_CODE_SUCCESS);
    await pending;
  });

  it("RPC stop: aborts the turn, closes stdin, and ends as stopped (not failed)", async () => {
    setup("rpc", WITH_STDIN);
    const pending = tool.execute("id", { agent: "worker", task: "t" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await spawned(1);
    const proc = h.procs[0];
    emitChildEvents(proc, [{ type: "agent_start" }]);
    getRun("s1")?.handle?.stop();
    expect(stdinCommands(proc).some((c) => c.type === "abort")).toBe(true);
    expect(stdinOf(proc).end).toHaveBeenCalled();

    emitChildEvents(proc, [
      { type: "message_end", message: { role: "assistant", content: [], stopReason: "aborted" } },
      { type: "agent_end" },
    ]);
    proc.emit("close", EXIT_CODE_SUCCESS);
    await pending;
    expect(getRun("s1")?.status).toBe("stopped");
    expect(getRun("s1")?.result?.progress.status).toBe("stopped");
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it("RPC stop escalates to a kill when the child does not exit", async () => {
    setup("rpc", WITH_STDIN);
    const pending = tool.execute("id", { agent: "worker", task: "t" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await spawned(1);
    const proc = h.procs[0];
    getRun("s1")?.handle?.stop();
    await vi.advanceTimersByTimeAsync(10_100);
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    proc.emit("close", EXIT_CODE_SUCCESS);
    await pending;
  });

  it("JSON stop terminates the child; steering is not available", async () => {
    setup("json", NO_STDIN);
    const pending = tool.execute("id", { agent: "worker", task: "t" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await spawned(1);
    const handle = getRun("s1")?.handle;
    expect(handle?.spawnMode).toBe("json");
    expect(handle?.steer("x")).toBe(false);
    handle?.stop();
    expect(h.procs[0].kill).toHaveBeenCalledWith("SIGTERM");
    h.procs[0].emit("close", 143);
    await pending;
    expect(getRun("s1")?.status).toBe("stopped");
  });

  it("stopping a queued run cancels it without spawning", async () => {
    setTestSettings({ spawnMode: "json", subagentConcurrency: 1 });
    h = createDispatchHarness([{ name: "worker" }], NO_STDIN);
    tool = h.tools.get("subagent") as ToolDefinition;
    const tasks = [
      { agent: "worker", task: "a" },
      { agent: "worker", task: "b" },
    ];
    const pending = tool.execute("id", { tasks }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await spawned(1);
    await vi.advanceTimersByTimeAsync(5);
    expect(h.procs).toHaveLength(1);
    expect(getRun("s2")?.status).toBe("queued");

    getRun("s2")?.handle?.stop();
    await vi.advanceTimersByTimeAsync(5);
    expect(getRun("s2")?.status).toBe("stopped");

    emitChildEvents(h.procs[0], [assistantEnd("a done")]);
    h.procs[0].emit("close", EXIT_CODE_SUCCESS);
    await pending;
    expect(h.procs).toHaveLength(1); // the queued run never spawned
    expect(getRun("s1")?.status).toBe("completed");
  });

  it("the final answer ignores streamed text of an unfinished next message", async () => {
    setup("json", NO_STDIN);
    const pending = tool.execute("id", { agent: "worker", task: "t" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await spawned(1);
    emitChildEvents(h.procs[0], [
      assistantEnd("complete message"),
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " partial" } },
    ]);
    h.procs[0].emit("close", EXIT_CODE_SUCCESS);
    await pending;
    const result = getRun("s1")?.result;
    expect(result?.finalAnswer).toBe("complete message");
    expect(result?.output).toBe("complete message partial");
  });

  it("records the conversation in the run transcript", async () => {
    setup("json", NO_STDIN);
    const pending = tool.execute("id", { agent: "worker", task: "t" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await spawned(1);
    emitChildEvents(h.procs[0], [
      { type: "message_end", message: { role: "user", content: [{ type: "text", text: "Task: t" }] } },
      { type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } },
      {
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "read",
        result: { content: [{ type: "text", text: "file body" }] },
        isError: false,
      },
      assistantEnd("done"),
    ]);
    h.procs[0].emit("close", EXIT_CODE_SUCCESS);
    await pending;
    const kinds = getRun("s1")?.transcript.items.map((i) => i.kind);
    expect(kinds).toEqual(["user", "tool", "assistant"]);
    const tool1 = getRun("s1")?.transcript.items[1];
    expect(tool1).toMatchObject({ kind: "tool", toolName: "read", done: true, isError: false });
  });
});
