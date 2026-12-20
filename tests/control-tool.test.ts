// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ChildProcess } from "node:child_process";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, type vi } from "vitest";
import { _resetAllTestHooks } from "../src/extension.js";
import { getCall, getRun } from "../src/run-registry.js";
import { QUERY_MAX_CHARS } from "../src/run-search.js";
import type { SubagentSettings } from "../src/schema.js";
import {
  assistantEnd,
  createDispatchHarness,
  type DispatchHarness,
  EXIT_CODE_SUCCESS,
  emitChildEvents,
  finishChild,
  injectEmptyModelConfig,
  setTestSettings,
  waitForProcs,
} from "./test-helpers.js";

const WITH_STDIN = true;
const NO_STDIN = false;
const NO_SIGNAL: AbortSignal | undefined = undefined;
const NO_UPDATES: Parameters<ToolDefinition["execute"]>[3] = undefined;
const QUERY_PROP = "query";
const DURATION = " · 00:00:0";
/** Lists taken moments apart may differ in a run's elapsed time only. */
const withoutDuration = (text: string): string => text.replace(/ · \d\d:\d\d:\d\d(?= · call)/g, DURATION);
const sessionFile = (id: string): string => getRun(id)?.sessionFile ?? "(no session file)";

type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;
const textOf = (result: ToolResult) => (result.content[0] as { text: string }).text;

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
};

const QUEUED_S2 = "Message queued for s2; the subagent gets it with its task when it starts.";
const QUEUED_HEADER = "\n\nMessages sent while this task was waiting to start (oldest first):\n\n";

type MockStdin = { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
const stdinCommands = (proc: ChildProcess) =>
  (proc.stdin as unknown as MockStdin).write.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

describe("subagent_control", () => {
  let h: DispatchHarness;
  let subagent: ToolDefinition;
  let control: ToolDefinition;

  const setup = (settings: Partial<SubagentSettings>, withStdin: boolean) => {
    setTestSettings({ backgroundSubagents: true, spawnMode: "json", ...settings });
    h = createDispatchHarness([{ name: "worker", model: "zai/glm-5" }, { name: "reviewer" }], withStdin);
    subagent = h.tools.get("subagent") as ToolDefinition;
    control = h.tools.get("subagent_control") as ToolDefinition;
    h.emitter.emit("session_start", { type: "session_start", reason: "startup" }, h.ctx);
  };

  const ctl = (params: Record<string, unknown>) => control.execute("ctl", params, NO_SIGNAL, NO_UPDATES, h.ctx);
  const dispatch = (params: Record<string, unknown>) => subagent.execute("sub", params, NO_SIGNAL, NO_UPDATES, h.ctx);
  const reports = () => h.pi.sendMessage.mock.calls.map((c) => c[0].content[0].text as string);
  /** The arguments of the `n`-th spawned child (0-based). */
  const spawnArgs = (n: number) => h.spawnMock.mock.calls[n][1] as string[];

  beforeEach(() => {
    _resetAllTestHooks();
    injectEmptyModelConfig();
  });

  afterEach(() => _resetAllTestHooks());

  describe("list", () => {
    it("reports an empty session", async () => {
      setup({}, NO_STDIN);
      expect(textOf(await ctl({ action: "list" }))).toBe("No subagents in this session.");
    });

    it("lists every run with status, model, call, and session file", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      const text = textOf(await ctl({ action: "list" }));
      const session = getRun("s1")?.sessionFile;
      expect(text).toMatch(
        /^Subagents in this session:\n- s1 worker · running · zai\/glm-5 · \d\d:\d\d:\d\d · call c1 · session: /,
      );
      expect(text.endsWith(`session: ${session}`)).toBe(true);
    });

    it("an empty query lists every run, exactly like no query", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      const text = textOf(await ctl({ action: "list", query: "" }));
      expect(text.split("\n")[1]).toMatch(/^- s1 worker · running · zai\/glm-5 · \d\d:\d\d:\d\d · /);
      expect(withoutDuration(text)).toBe(withoutDuration(textOf(await ctl({ action: "list" }))));
    });

    it("lists only the runs a regex query matches, under a header naming it", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "Review the auth flow" });
      await dispatch({ agent: "reviewer", task: "Check the docs" });
      await waitForProcs(h.procs, 2);

      const byTask = textOf(await ctl({ action: "list", query: "auth" }));
      expect(byTask.split("\n")).toHaveLength(2);
      expect(byTask.split("\n")[0]).toBe("Subagents in this session matching /auth/ (1 of 2):");
      expect(byTask.split("\n")[1]).toMatch(
        /^- s1 worker · running · zai\/glm-5 · \d\d:\d\d:\d\d · call c1 · session: /,
      );
      expect(byTask.endsWith(`session: ${sessionFile("s1")}`)).toBe(true);

      const agentQuery = "^reviewer$";
      const byAgent = textOf(await ctl({ action: "list", query: agentQuery }));
      expect(byAgent.split("\n")).toHaveLength(2);
      expect(byAgent.split("\n")[0]).toBe(`Subagents in this session matching /${agentQuery}/ (1 of 2):`);
      expect(byAgent.split("\n")[1]).toMatch(
        /^- s2 reviewer · running · \(pi default\) · \d\d:\d\d:\d\d · call c2 · session: /,
      );

      const both = textOf(await ctl({ action: "list", query: "running" }));
      expect(both.split("\n")[0]).toBe("Subagents in this session matching /running/ (2 of 2):");
      expect(both.split("\n")).toHaveLength(3);
    });

    it("reports when nothing matches", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      const result = await ctl({ action: "list", query: "zzz" });
      expect(textOf(result)).toBe("No subagents in this session match /zzz/.");
      expect(result.isError).toBeUndefined();
    });

    it("an empty session reads the same with a query", async () => {
      setup({}, NO_STDIN);
      expect(textOf(await ctl({ action: "list", query: "x" }))).toBe("No subagents in this session.");
    });

    it("rejects a query that cannot run, as an error naming the reason", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });

      const invalid = await ctl({ action: "list", query: "(" });
      expect(invalid.isError).toBe(true);
      expect(textOf(invalid)).toMatch(/^Invalid regex "\(": .+\. Retry with a fixed pattern\.$/);

      const unsafe = await ctl({ action: "list", query: "(a+)+" });
      expect(unsafe.isError).toBe(true);
      expect(textOf(unsafe)).toBe(
        'Regex "(a+)+" may backtrack catastrophically (nested/overlapping quantifiers). Rewrite it without overlapping repetition.',
      );

      const tooLong = await ctl({ action: "list", query: "a".repeat(QUERY_MAX_CHARS + 1) });
      expect(tooLong.isError).toBe(true);
      expect(textOf(tooLong)).toBe("Query too long (max 500 chars). Use a shorter regex.");
    });
  });

  describe("argument errors", () => {
    it("missing id / message, unknown id, call id", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      expect(textOf(await ctl({ action: "steer" }))).toBe("Missing id for action steer.");
      expect(textOf(await ctl({ action: "continue", id: "s1" }))).toBe("Missing message for action continue.");
      expect(textOf(await ctl({ action: "steer", id: "s9", message: "x" }))).toBe(
        "Unknown id: s9. Use action list to see subagent and call ids.",
      );
      expect(textOf(await ctl({ action: "steer", id: "c1", message: "x" }))).toBe(
        "c1 is a call id; steer and continue need a subagent id.",
      );
      expect((await ctl({ action: "stop", id: "s9" })).isError).toBe(true);
    });
  });

  describe("steer", () => {
    it("RPC: delivers the message to the running child", async () => {
      setup({ spawnMode: "rpc" }, WITH_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      expect(textOf(await ctl({ action: "steer", id: "s1", message: "focus on tests" }))).toBe(
        "Message sent to s1; it applies at the subagent's next turn boundary.",
      );
      expect(
        stdinCommands(h.procs[0]).some((c) => c.streamingBehavior === "steer" && c.message === "focus on tests"),
      ).toBe(true);
    });

    it("JSON: explains that steering needs RPC", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      expect(textOf(await ctl({ action: "steer", id: "s1", message: "x" }))).toBe(
        "Steering needs RPC spawn mode; subagent s1 runs in JSON mode.",
      );
    });

    it("a finished run is not running", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
      await settle();
      expect(textOf(await ctl({ action: "steer", id: "s1", message: "x" }))).toBe(
        "Subagent s1 is not running (status: completed).",
      );
    });

    it("a chain step waiting for the previous one gets the messages with its task when it starts", async () => {
      setup({}, NO_STDIN);
      await dispatch({
        chain: [
          { agent: "worker", task: "a" },
          { agent: "reviewer", task: "b {previous}" },
        ],
      });
      await waitForProcs(h.procs, 1);
      const first = await ctl({ action: "steer", id: "s2", message: "first\ncorrection" });
      expect(textOf(first)).toBe(QUEUED_S2);
      expect(first.isError).toBeUndefined();
      expect(textOf(await ctl({ action: "steer", id: "s2", message: "second correction" }))).toBe(QUEUED_S2);

      finishChild(h.procs[0], "a done", EXIT_CODE_SUCCESS);
      await waitForProcs(h.procs, 2);
      expect(spawnArgs(1)).toContain(
        `Task: b a done${QUEUED_HEADER}first\ncorrection\n\nsecond correction`, // JSON: the prompt is an argument
      );
      expect(getRun("s2")?.queuedMessages).toEqual([]);
      const messages = getRun("s2")?.result?.progress.recentTools.filter((e) => e.kind === "message");
      expect(messages?.map((e) => [e.tool, e.args])).toEqual([
        ["steer", "first correction"],
        ["steer", "second correction"],
      ]);
      finishChild(h.procs[1], "b done", EXIT_CODE_SUCCESS);
      await settle();
    });

    it("RPC: a run waiting for a slot gets the message in its first prompt, not as a later steer", async () => {
      setup({ spawnMode: "rpc", subagentConcurrency: 1 }, WITH_STDIN);
      await dispatch({
        tasks: [
          { agent: "worker", task: "a" },
          { agent: "reviewer", task: "b" },
        ],
      });
      await waitForProcs(h.procs, 1);
      await settle();
      expect(getRun("s2")?.status).toBe("queued");
      expect(textOf(await ctl({ action: "steer", id: "s2", message: "use the new API" }))).toBe(QUEUED_S2);

      finishChild(h.procs[0], "a done", EXIT_CODE_SUCCESS);
      await waitForProcs(h.procs, 2);
      const commands = stdinCommands(h.procs[1]);
      expect(commands[0]).toMatchObject({ type: "prompt", message: `Task: b${QUEUED_HEADER}use the new API` });
      expect(commands.some((c) => c.streamingBehavior === "steer")).toBe(false);
      finishChild(h.procs[1], "b done", EXIT_CODE_SUCCESS);
      await settle();
    });
  });

  describe("stop", () => {
    it("stopping one of several runs: the call's report still arrives later as a follow-up", async () => {
      setup({}, NO_STDIN);
      await dispatch({
        tasks: [
          { agent: "worker", task: "a" },
          { agent: "reviewer", task: "b" },
        ],
      });
      await waitForProcs(h.procs, 2);
      const pending = ctl({ action: "stop", id: "s1" });
      h.procs[0].emit("close", 143);
      expect(textOf(await pending)).toBe("Stopped s1. The report for call c1 arrives when its other subagents finish.");
      finishChild(h.procs[1], "b done", EXIT_CODE_SUCCESS);
      await settle();
      expect(reports()).toHaveLength(1);
      expect(reports()[0]).toContain("=== s1 worker · stopped ===");
      expect(reports()[0]).toContain("finished: 1/2 completed.");
    });

    it("stopping the last active run returns the report inline (no follow-up)", async () => {
      setup({}, NO_STDIN);
      await dispatch({
        tasks: [
          { agent: "worker", task: "a" },
          { agent: "reviewer", task: "b" },
        ],
      });
      await waitForProcs(h.procs, 2);
      finishChild(h.procs[0], "a done", EXIT_CODE_SUCCESS);
      await settle();
      const pending = ctl({ action: "stop", id: "s2" });
      h.procs[1].emit("close", 143);
      const text = textOf(await pending);
      expect(text.startsWith("Stopped s2.\n\nSubagent call c1 finished: 1/2 completed.")).toBe(true);
      expect(text).toContain("=== s2 reviewer · stopped ===");
      await settle();
      expect(reports()).toHaveLength(0);
    });

    it("stopping a call stops all its active runs and returns the report inline", async () => {
      setup({}, NO_STDIN);
      await dispatch({
        tasks: [
          { agent: "worker", task: "a" },
          { agent: "reviewer", task: "b" },
        ],
      });
      await waitForProcs(h.procs, 2);
      const pending = ctl({ action: "stop", id: "c1" });
      for (const proc of h.procs) proc.emit("close", 143);
      const text = textOf(await pending);
      expect(text.startsWith("Stopped call c1 (2 subagents).\n\nSubagent call c1 finished: 0/2 completed.")).toBe(true);
      expect(h.procs[0].kill).toHaveBeenCalled();
      expect(h.procs[1].kill).toHaveBeenCalled();
      await settle();
      expect(reports()).toHaveLength(0);
    });

    it("stopping a chain step ends the chain (later steps skipped) with the report inline", async () => {
      setup({}, NO_STDIN);
      await dispatch({
        chain: [
          { agent: "worker", task: "a" },
          { agent: "reviewer", task: "b {previous}" },
        ],
      });
      await waitForProcs(h.procs, 1);
      const pending = ctl({ action: "stop", id: "s1" });
      h.procs[0].emit("close", 143);
      const text = textOf(await pending);
      expect(text).toContain("finished: chain stopped at step 1/2.");
      expect(text).toContain("=== s2 reviewer · skipped ===");
      expect(h.procs).toHaveLength(1);
    });

    it("stopping a later chain step answers at once; the chain ends after the current step", async () => {
      setup({}, NO_STDIN);
      await dispatch({
        chain: [
          { agent: "worker", task: "a" },
          { agent: "reviewer", task: "b {previous}" },
        ],
      });
      await waitForProcs(h.procs, 1);
      expect(textOf(await ctl({ action: "stop", id: "s2" }))).toBe(
        "Stopped s2. The report for call c1 arrives when its other subagents finish.",
      );
      finishChild(h.procs[0], "a done", EXIT_CODE_SUCCESS);
      await settle();
      expect(h.procs).toHaveLength(1); // the stopped step never started
      expect(reports()).toHaveLength(1);
      expect(reports()[0]).toContain("finished: chain stopped at step 2/2.");
      expect(reports()[0]).toContain("=== s2 reviewer · stopped ===");
    });

    it("a finished run cannot be stopped", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
      await settle();
      expect(textOf(await ctl({ action: "stop", id: "s1" }))).toBe("Subagent s1 is not running (status: completed).");
    });

    it("a call without running subagents says so", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
      await settle();
      expect(textOf(await ctl({ action: "stop", id: "c1" }))).toBe("Call c1 has no running subagents.");
    });
  });

  describe("continue", () => {
    it("running RPC run: queues the message as a follow-up of the current call", async () => {
      setup({ spawnMode: "rpc" }, WITH_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      expect(textOf(await ctl({ action: "continue", id: "s1", message: "also docs" }))).toBe(
        "Message queued for s1; it is handled after the current turn, and the answer arrives in the report for call c1.",
      );
      expect(
        stdinCommands(h.procs[0]).some((c) => c.streamingBehavior === "followUp" && c.message === "also docs"),
      ).toBe(true);
    });

    it("running JSON run: asks to wait for the report", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      expect(textOf(await ctl({ action: "continue", id: "s1", message: "x" }))).toBe(
        "Subagent s1 is still running in JSON mode and cannot receive messages; wait for its report.",
      );
    });

    it("finished run (background): resumes its session in a new call with its own report", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      finishChild(h.procs[0], "first answer", EXIT_CODE_SUCCESS);
      await settle();
      const session = getRun("s1")?.sessionFile;

      const started = await ctl({ action: "continue", id: "s1", message: "Now add tests." });
      expect(textOf(started)).toBe(
        [
          "Started in background: call c2 (1 subagent). A single report for this call arrives as a follow-up message when all its subagents finish. Do not poll or wait: continue with independent work or end your turn.",
          `- s1 worker · model zai/glm-5 · session: ${session}`,
        ].join("\n"),
      );
      await waitForProcs(h.procs, 2);
      const args = h.spawnMock.mock.calls[1][1] as string[];
      expect(args[args.indexOf("--session") + 1]).toBe(session);
      expect(args).toContain("Now add tests.");

      emitChildEvents(h.procs[1], [assistantEnd("tests added")]);
      h.procs[1].emit("close", EXIT_CODE_SUCCESS);
      await settle();
      expect(reports()).toHaveLength(2);
      expect(reports()[1]).toBe(
        [
          "Subagent call c2 finished: 1/1 completed.",
          `=== s1 worker · completed · zai/glm-5 ===\nsession: ${session}\ntests added`,
        ].join("\n\n"),
      );
      expect(getCall("c2")?.runIds).toEqual(["s1"]);
      expect(getRun("s1")?.callId).toBe("c2");
    });

    it("a requested model that is not usable keeps the run's previous model", async () => {
      setup({}, NO_STDIN);
      await dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
      await settle();
      const started = textOf(await ctl({ action: "continue", id: "s1", message: "more", model: "nope/x" }));
      expect(started).toContain("- s1 worker · model zai/glm-5 (requested nope/x ignored: unknown model) · session:");
    });

    it("foreground (background off): returns the continuation's report inline", async () => {
      setup({ backgroundSubagents: false }, NO_STDIN);
      const first = dispatch({ agent: "worker", task: "a" });
      await waitForProcs(h.procs, 1);
      finishChild(h.procs[0], "first", EXIT_CODE_SUCCESS);
      await first;
      const pending = ctl({ action: "continue", id: "s1", message: "more" });
      await waitForProcs(h.procs, 2);
      finishChild(h.procs[1], "second", EXIT_CODE_SUCCESS);
      const text = textOf(await pending);
      expect(text.startsWith("Subagent call c2 finished: 1/1 completed.")).toBe(true);
      expect(text.endsWith("\nsecond")).toBe(true);
    });

    it("a queued run: the message goes with its task when it starts", async () => {
      setup({ subagentConcurrency: 1 }, NO_STDIN);
      await dispatch({
        tasks: [
          { agent: "worker", task: "a" },
          { agent: "reviewer", task: "b" },
        ],
      });
      await waitForProcs(h.procs, 1);
      await settle();
      expect(textOf(await ctl({ action: "continue", id: "s2", message: "also docs" }))).toBe(QUEUED_S2);

      finishChild(h.procs[0], "a done", EXIT_CODE_SUCCESS);
      await waitForProcs(h.procs, 2);
      expect(spawnArgs(1)).toContain(`Task: b${QUEUED_HEADER}also docs`);
      expect(getCall("c2")).toBeUndefined(); // no new call: the run's own call delivers the answer
      finishChild(h.procs[1], "b done", EXIT_CODE_SUCCESS);
      await settle();
    });

    it("a run stopped before it started has no session to continue", async () => {
      setup({ subagentConcurrency: 1 }, NO_STDIN);
      await dispatch({
        tasks: [
          { agent: "worker", task: "a" },
          { agent: "reviewer", task: "b" },
        ],
      });
      await waitForProcs(h.procs, 1);
      await settle();
      await ctl({ action: "stop", id: "s2" });
      expect(textOf(await ctl({ action: "continue", id: "s2", message: "x" }))).toBe(
        "Subagent s2 is not running (status: stopped).",
      );
      finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
      await settle();
    });
  });

  it("the tool exists only in the root session", () => {
    process.env.PI_SUBAGENT_CHILD_AGENT = "worker";
    try {
      setTestSettings(null);
      const child = createDispatchHarness([{ name: "worker" }], NO_STDIN);
      expect(child.tools.has("subagent_control")).toBe(false);
      expect(child.tools.has("subagent")).toBe(true);
    } finally {
      delete process.env.PI_SUBAGENT_CHILD_AGENT;
    }
  });

  it("the schema offers an optional regex query for list, before the model field", () => {
    setup({}, NO_STDIN);
    const props = (control.parameters as { properties: Record<string, { description?: string }> }).properties;
    expect(Object.keys(props)).toEqual(["action", "id", "message", QUERY_PROP, "model"]);
    expect(props[QUERY_PROP].description).toBe(
      "Regex (JS) for list: only the subagents whose id, agent, task, status, model, call id, session file, or last message match. A pattern that runs too long is stopped; the matches found so far are listed with a note to narrow the query.",
    );
    expect(props.model.description).toBe("Optional model override for subagent over the user's configuration.");
    expect(control.description).toContain(
      "list — every subagent with id, status, model, and session file, or only those matching a regex query;",
    );
  });

  it("model override off: the control schema has no model field", () => {
    setup({ modelOverride: "off" }, NO_STDIN);
    const tool = h.tools.get("subagent_control") as ToolDefinition;
    const props = (tool.parameters as { properties: Record<string, { description?: string }> }).properties;
    expect(Object.keys(props)).toEqual(["action", "id", "message", QUERY_PROP]);
    expect(props[QUERY_PROP].description).toBe(
      "Regex (JS) for list: only the subagents whose id, agent, task, status, model, call id, session file, or last message match. A pattern that runs too long is stopped; the matches found so far are listed with a note to narrow the query.",
    );
  });

  it("the subagent description points at subagent_control in the root session", () => {
    setup({}, NO_STDIN);
    expect(subagent.description).toContain("Use subagent_control to list, steer, stop, or continue subagents.");
  });
});
