// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * Subagents are listed again after a resume: the call records carried by tool results and reports
 * are read back from the session branch, and a restored run's transcript comes from its session
 * file.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _resetAllTestHooks } from "../src/extension.js";
import { loadRestoredTranscript, readCallRecords } from "../src/run-records.js";
import { getCall, getRun, listCalls, runsOf, type SubagentCall, type SubagentRun } from "../src/run-registry.js";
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
const REPORT_TYPE = "subagent-report";

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
};

describe("subagent runs restored from the session", () => {
  let h: DispatchHarness;
  /** The session branch as pi would record it: tool results and delivered report messages. */
  let entries: unknown[];

  const dispatch = async (params: Record<string, unknown>) => {
    const result = await (h.tools.get("subagent") as ToolDefinition).execute(
      "id",
      params,
      NO_SIGNAL,
      NO_UPDATES,
      h.ctx,
    );
    entries.push({ type: "message", message: { role: "toolResult", toolName: "subagent", details: result.details } });
  };

  /** Record the reports delivered so far (pi appends follow-up messages to the session). */
  const recordReports = () => {
    for (const [message] of h.pi.sendMessage.mock.calls) {
      entries.push({ type: "custom_message", customType: message.customType, details: message.details });
    }
    h.pi.sendMessage.mockClear();
  };

  /** End the session (pi resumes another one) and start it again from `entries`. */
  const resume = () => {
    h.emitter.emit("session_shutdown", { type: "session_shutdown", reason: "resume" }, h.ctx);
    const ctx = { ...h.ctx, sessionManager: { getBranch: () => entries } };
    h.emitter.emit("session_start", { type: "session_start", reason: "resume" }, ctx);
  };

  beforeEach(() => {
    _resetAllTestHooks();
    setTestSettings({ backgroundSubagents: true, spawnMode: "json" });
    injectEmptyModelConfig();
    h = createDispatchHarness([{ name: "worker" }, { name: "reviewer" }], NO_STDIN);
    h.emitter.emit("session_start", { type: "session_start", reason: "startup" }, h.ctx);
    entries = [];
  });

  afterEach(() => _resetAllTestHooks());

  it("finished runs come back with status, last message, and session file; new ids continue after them", async () => {
    await dispatch({
      tasks: [
        { agent: "worker", task: "build" },
        { agent: "reviewer", task: "review" },
      ],
    });
    await waitForProcs(h.procs, 2);
    finishChild(h.procs[0], "built it", EXIT_CODE_SUCCESS);
    finishChild(h.procs[1], "looks fine", EXIT_CODE_SUCCESS);
    await settle();
    recordReports();
    const session = getRun("s1")?.sessionFile;

    resume();
    expect(listCalls().map((c) => c.id)).toEqual(["c1"]);
    const s1 = getRun("s1");
    expect(s1).toMatchObject({
      status: "completed",
      agent: "worker",
      task: "build",
      sessionFile: session,
      restored: true,
    });
    expect(s1?.result?.finalAnswer).toBe("built it");
    expect(s1?.deliveredAnswer).toBe("built it"); // the report carried it
    expect(getRun("s2")?.status).toBe("completed");

    await dispatch({ agent: "worker", task: "next" });
    await waitForProcs(h.procs, 3);
    expect(getCall("c2")).toBeDefined();
    expect(getRun("s3")?.task).toBe("next");
    finishChild(h.procs[2], "ok", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("a run still going when the session ended comes back stopped (started when its session file exists)", async () => {
    await dispatch({
      tasks: [
        { agent: "worker", task: "long" },
        { agent: "reviewer", task: "never ran" },
      ],
    });
    await waitForProcs(h.procs, 2);
    // Only the start result was recorded (before the children spawned): point the first run at a
    // session file that exists, as a started child's would.
    const dir = mkdtempSync(join(tmpdir(), "pi-subagent-records-"));
    try {
      const file = join(dir, "s1.jsonl");
      writeFileSync(file, "");
      const start = entries[0] as { message: { details: { call: { runs: Array<{ sessionFile: string }> } } } };
      start.message.details.call.runs[0].sessionFile = file;
      start.message.details.call.runs[1].sessionFile = join(dir, "missing.jsonl");
      resume();
      expect(getRun("s1")).toMatchObject({ status: "stopped", started: true });
      expect(getRun("s2")).toMatchObject({ status: "stopped", started: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a continued run is listed under both calls; the earlier one keeps how it ended there", async () => {
    await dispatch({ agent: "worker", task: "first" });
    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "first answer", EXIT_CODE_SUCCESS);
    await settle();
    recordReports();
    const control = h.tools.get("subagent_control") as ToolDefinition;
    const started = await control.execute(
      "id",
      { action: "continue", id: "s1", message: "more" },
      NO_SIGNAL,
      NO_UPDATES,
      h.ctx,
    );
    entries.push({
      type: "message",
      message: { role: "toolResult", toolName: "subagent_control", details: started.details },
    });
    await waitForProcs(h.procs, 2);
    finishChild(h.procs[1], "second answer", EXIT_CODE_SUCCESS);
    await settle();
    recordReports();

    resume();
    expect(runsOf(getCall("c1") as SubagentCall)[0]?.result?.finalAnswer).toBe("first answer");
    expect(runsOf(getCall("c2") as SubagentCall)[0]?.result?.finalAnswer).toBe("second answer");
    expect(getRun("s1")?.callId).toBe("c2");
  });

  it("only results of the subagent tools and report messages are read; malformed records are skipped", () => {
    const record = {
      id: "c1",
      mode: "single",
      background: true,
      runs: [{ id: "s1", agent: "worker", sessionFile: "/x.jsonl", status: "completed" }],
    };
    const records = readCallRecords(
      [
        { type: "message", message: { role: "toolResult", toolName: "bash", details: { call: record } } },
        { type: "custom_message", customType: "other", details: { call: record } },
        { type: "custom_message", customType: REPORT_TYPE, details: { call: { id: "c2", runs: "nope" } } },
        { type: "message", message: { role: "toolResult", toolName: "subagent", details: { call: record } } },
      ],
      REPORT_TYPE,
      ["subagent", "subagent_control"],
    );
    expect(records).toEqual([record]);
  });

  describe("transcripts of restored runs", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "pi-subagent-records-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("is read from the run's session file", async () => {
      await dispatch({ agent: "worker", task: "t" });
      await waitForProcs(h.procs, 1);
      finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
      await settle();
      recordReports();
      const file = join(dir, "session.jsonl");
      const lines = [
        { type: "session", id: "x" },
        { type: "message", message: { role: "user", content: [{ type: "text", text: "Task: t" }] } },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "reading" },
              { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
            ],
          },
        },
        {
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "t1",
            toolName: "read",
            content: [{ type: "text", text: "A" }],
            isError: false,
          },
        },
        { type: "compaction", summary: "s" },
        "not json",
      ];
      writeFileSync(file, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
      for (const entry of entries as Array<{
        message?: { details?: { call?: { runs: Array<{ sessionFile: string }> } } };
        details?: { call?: { runs: Array<{ sessionFile: string }> } };
      }>) {
        const call = entry.message?.details?.call ?? entry.details?.call;
        for (const run of call?.runs ?? []) run.sessionFile = file;
      }

      resume();
      const run = getRun("s1");
      expect(run?.transcript.items).toEqual([]);
      expect(loadRestoredTranscript(run as SubagentRun)).toBeUndefined();
      expect(run?.transcript.items.map((i) => i.kind)).toEqual(["user", "assistant", "tool", "compaction"]);
      expect(run?.transcript.items[2]).toMatchObject({ toolName: "read", done: true, args: { path: "a.ts" } });
    });

    it("a missing session file reports why", async () => {
      await dispatch({ agent: "worker", task: "t" });
      await waitForProcs(h.procs, 1);
      finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
      await settle();
      recordReports();
      resume();
      const reason = loadRestoredTranscript(getRun("s1") as SubagentRun);
      expect(reason).toMatch(/ENOENT/);
      expect(loadRestoredTranscript(getRun("s1") as SubagentRun)).toBe(reason); // read once
    });
  });
});
