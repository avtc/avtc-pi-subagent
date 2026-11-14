// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _modelResolvers, _resetAllTestHooks } from "../src/extension.js";
import type { ReportDetails } from "../src/report.js";
import { renderBackgroundStart, renderReportMessage } from "../src/report-render.js";
import { getCall, getRun, listCalls, listRuns } from "../src/run-registry.js";
import type { SubagentDetails } from "../src/types.js";
import {
  collectText,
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
const COLLAPSED = false;
const EXPANDED = true;

type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;
const textOf = (result: ToolResult) => (result.content[0] as { text: string }).text;

/** Let detached background work (and its .then chain) settle. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
};

describe("background subagent calls (root session)", () => {
  let h: DispatchHarness;
  let tool: ToolDefinition;

  const startSession = () => h.emitter.emit("session_start", { type: "session_start", reason: "startup" }, h.ctx);

  beforeEach(() => {
    _resetAllTestHooks();
    setTestSettings({ backgroundSubagents: true, spawnMode: "json" });
    injectEmptyModelConfig();
    h = createDispatchHarness([{ name: "worker", model: "zai/glm-5" }, { name: "reviewer" }], NO_STDIN);
    tool = h.tools.get("subagent") as ToolDefinition;
  });

  afterEach(() => _resetAllTestHooks());

  const sessionOf = (runId: string) => getRun(runId)?.sessionFile;

  it("returns immediately with ids, models and session files; the report follows when the run ends", async () => {
    startSession();
    const result = await tool.execute("id", { agent: "worker", task: "t" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    expect(textOf(result)).toBe(
      [
        "Started in background: call c1 (1 subagent). A single report for this call arrives as a follow-up message when all its subagents finish. Do not poll or wait: continue with independent work or end your turn.",
        `- s1 worker · model zai/glm-5 · session: ${sessionOf("s1")}`,
      ].join("\n"),
    );
    expect((result.details as SubagentDetails).background).toEqual({
      callId: "c1",
      runs: [{ id: "s1", agent: "worker", model: "zai/glm-5" }],
    });
    expect(h.pi.sendMessage).not.toHaveBeenCalled();

    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "the answer", EXIT_CODE_SUCCESS);
    await settle();

    expect(h.pi.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = h.pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ deliverAs: "followUp", triggerTurn: true });
    expect(message).toMatchObject({ customType: "subagent-report", display: true });
    expect(message.content[0].text).toBe(
      [
        "Subagent call c1 finished: 1/1 completed.",
        `=== s1 worker · completed · zai/glm-5 ===\nsession: ${sessionOf("s1")}\nthe answer`,
      ].join("\n\n"),
    );
    expect((message.details as ReportDetails).runs[0]).toMatchObject({
      id: "s1",
      status: "completed",
      finalAnswer: "the answer",
    });
    expect(getCall("c1")).toMatchObject({ background: true, delivered: true, state: "finished" });
  });

  it("parallel: one report, only after every run finished", async () => {
    startSession();
    const tasks = [
      { agent: "worker", task: "a" },
      { agent: "reviewer", task: "b" },
    ];
    await tool.execute("id", { tasks }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 2);
    finishChild(h.procs[0], "a done", EXIT_CODE_SUCCESS);
    await settle();
    expect(h.pi.sendMessage).not.toHaveBeenCalled();
    finishChild(h.procs[1], "b done", EXIT_CODE_SUCCESS);
    await settle();
    expect(h.pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.pi.sendMessage.mock.calls[0][0].content[0].text).toContain("finished: 2/2 completed.");
  });

  it("each call delivers its own report", async () => {
    startSession();
    await tool.execute("id1", { agent: "worker", task: "a" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await tool.execute("id2", { agent: "reviewer", task: "b" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 2);
    finishChild(h.procs[1], "b done", EXIT_CODE_SUCCESS);
    finishChild(h.procs[0], "a done", EXIT_CODE_SUCCESS);
    await settle();
    const texts = h.pi.sendMessage.mock.calls.map((c) => c[0].content[0].text as string);
    expect(texts).toHaveLength(2);
    expect(texts.some((t) => t.startsWith("Subagent call c1 finished"))).toBe(true);
    expect(texts.some((t) => t.startsWith("Subagent call c2 finished"))).toBe(true);
  });

  it("a report that finishes before a session is bound is queued, then delivered on session_start", async () => {
    await tool.execute("id", { agent: "worker", task: "a" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
    expect(h.pi.sendMessage).not.toHaveBeenCalled();
    startSession();
    expect(h.pi.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("the parent's abort signal (Esc) does not stop a background run", async () => {
    startSession();
    const esc = new AbortController();
    await tool.execute("id", { agent: "worker", task: "a" }, esc.signal, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 1);
    esc.abort();
    await settle();
    expect(h.procs[0].kill).not.toHaveBeenCalled();
    expect(getRun("s1")?.status).toBe("running");
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
    expect(getRun("s1")?.status).toBe("completed");
  });

  it("rejects the whole call up front when an agent is unknown — nothing starts", async () => {
    startSession();
    const tasks = [
      { agent: "worker", task: "a" },
      { agent: "ghost", task: "b" },
    ];
    const result = await tool.execute("id", { tasks }, NO_SIGNAL, NO_UPDATES, h.ctx);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Call rejected, nothing started: Unknown agent: "ghost"\./);
    await settle();
    expect(h.spawnMock).not.toHaveBeenCalled();
    expect(getCall("c1")).toBeUndefined();
  });

  it("rejects a call whose cwd does not exist", async () => {
    startSession();
    const result = await tool.execute(
      "id",
      { agent: "worker", task: "a", cwd: "/definitely/not/here" },
      NO_SIGNAL,
      NO_UPDATES,
      h.ctx,
    );
    expect(textOf(result)).toMatch(/^Call rejected, nothing started: Subagent cwd does not exist: /);
  });

  it("too many parallel tasks is a rejection too", async () => {
    startSession();
    const tasks = Array.from({ length: 17 }, (_, i) => ({ agent: "worker", task: `t${i}` }));
    const result = await tool.execute("id", { tasks }, NO_SIGNAL, NO_UPDATES, h.ctx);
    expect(textOf(result)).toBe("Call rejected, nothing started: Too many parallel tasks (17). Max is 16.");
    expect(result.isError).toBe(true);
  });

  it("a call with no or two modes is a rejection too", async () => {
    startSession();
    const result = await tool.execute(
      "id",
      { agent: "worker", task: "a", tasks: [{ agent: "worker", task: "b" }] },
      NO_SIGNAL,
      NO_UPDATES,
      h.ctx,
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(
      /^Call rejected, nothing started: Invalid parameters\. Provide exactly one mode\.\nAvailable agents: /,
    );
  });

  it("a planning failure leaves no call or queued runs behind", async () => {
    startSession();
    // Fails on the second item, after the first run was recorded.
    _modelResolvers.push(({ agentName }) => {
      if (agentName === "reviewer") throw new Error("resolver failed");
      return undefined;
    });
    const tasks = [
      { agent: "worker", task: "a" },
      { agent: "reviewer", task: "b" },
    ];
    await expect(tool.execute("id", { tasks }, NO_SIGNAL, NO_UPDATES, h.ctx)).rejects.toThrow("resolver failed");
    expect(listCalls()).toEqual([]);
    expect(listRuns()).toEqual([]);
  });

  it("inside a subagent (child process) calls stay in the foreground", async () => {
    process.env.PI_SUBAGENT_CHILD_AGENT = "worker";
    try {
      const pending = tool.execute("id", { agent: "reviewer", task: "a" }, NO_SIGNAL, NO_UPDATES, h.ctx);
      await waitForProcs(h.procs, 1);
      finishChild(h.procs[0], "inline", EXIT_CODE_SUCCESS);
      const result = await pending;
      expect(textOf(result)).toContain("Subagent call c1 finished: 1/1 completed.");
      expect(getCall("c1")?.background).toBe(false);
    } finally {
      delete process.env.PI_SUBAGENT_CHILD_AGENT;
    }
  });

  it("the description announces background calls only while the setting is on", () => {
    startSession();
    const tool1 = h.tools.get("subagent") as ToolDefinition;
    expect(tool1.description).toContain("Calls run in the background:");
    setTestSettings({ backgroundSubagents: false });
    startSession();
    expect((h.tools.get("subagent") as ToolDefinition).description).not.toContain("Calls run in the background:");
  });

  it("registers the report message renderer", () => {
    expect(h.pi.registerMessageRenderer).toHaveBeenCalledWith("subagent-report", expect.any(Function));
  });
});

describe("background rendering", () => {
  it("tool row lists what was started", () => {
    const lines = collectText(
      renderBackgroundStart(
        {
          callId: "c1",
          runs: [
            { id: "s1", agent: "worker", model: "zai/glm-5" },
            { id: "s2", agent: "reviewer", model: "local/hy3 (requested foo/bar ignored: not in allowed models)" },
          ],
        },
        mockTheme,
      ) as unknown as Parameters<typeof collectText>[0],
    );
    expect(lines).toEqual([
      "Background call c1 · 2 subagents · report will follow",
      " ▸ worker s1 · zai/glm-5",
      " ▸ reviewer s2 · local/hy3 (requested foo/bar ignored: not in allowed models)",
    ]);
  });

  const details: ReportDetails = {
    callId: "c1",
    mode: "parallel",
    outcome: "1/3 completed",
    runs: [
      {
        id: "s1",
        agent: "worker",
        status: "completed",
        model: "zai/glm-5",
        usage: { turns: 3, input: 12_000, output: 2_000, cacheRead: 0, cacheWrite: 0, cost: 0.0123, contextTokens: 0 },
        elapsedMs: 192_000,
        finalAnswer: "**done**",
        error: undefined,
      },
      {
        id: "s2",
        agent: "reviewer",
        status: "stopped",
        model: undefined,
        usage: undefined,
        elapsedMs: undefined,
        finalAnswer: undefined,
        error: undefined,
      },
      {
        id: "s3",
        agent: "worker",
        status: "failed",
        model: undefined,
        usage: undefined,
        elapsedMs: undefined,
        finalAnswer: undefined,
        error: "Subagent timed out after 10800s",
      },
    ],
  };

  it("report: header + one row per run, collapsed", () => {
    const lines = collectText(
      renderReportMessage(details, COLLAPSED, mockTheme) as unknown as Parameters<typeof collectText>[0],
    );
    expect(lines).toEqual([
      "Subagent call c1 · 1/3 completed",
      " ✓ worker s1 · zai/glm-5 · 3⟳ · ↑12k ↓2.0k · $0.0123 · 00:03:12",
      " ■ reviewer s2 · stopped",
      " ✗ worker s3 · failed: Subagent timed out after 10800s",
      "(Ctrl+O to expand)",
    ]);
  });

  it("report: expanded shows the final answers", () => {
    const container = renderReportMessage(details, EXPANDED, mockTheme);
    expect(container.children.length).toBe(5); // header, 3 rows, 1 answer
  });
});
