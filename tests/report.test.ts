// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import { describe, expect, it } from "vitest";
import { createPlaceholderResult } from "../src/progress-tracking.js";
import { buildCallReport, describeModel } from "../src/report.js";
import type { RunStatus, SubagentCall, SubagentRun } from "../src/run-registry.js";
import { createTranscript } from "../src/transcript.js";
import type { ExecutionMode } from "../src/types.js";

const NOT_IGNORED = undefined;

function call(mode: ExecutionMode, runIds: string[]): SubagentCall {
  return {
    id: "c1",
    mode,
    runIds,
    background: true,
    state: "finished",
    delivered: false,
    triggerTurn: true,
    finished: undefined,
    snapshots: new Map(),
  };
}

function run(
  id: string,
  agent: string,
  status: RunStatus,
  fields: { answer?: string; model?: string; error?: string; started?: boolean },
): SubagentRun {
  const result = createPlaceholderResult({ agent, task: "t", model: fields.model });
  if (fields.answer !== undefined) result.finalAnswer = fields.answer;
  if (fields.error !== undefined) result.errorMessage = fields.error;
  return {
    id,
    callId: "c1",
    agent,
    task: "t",
    cwd: undefined,
    sessionFile: `/sessions/${id}.jsonl`,
    isFork: false,
    model: fields.model,
    modelIgnored: undefined,
    status,
    stopRequested: false,
    started: fields.started ?? status !== "skipped",
    background: true,
    result: status === "skipped" ? undefined : result,
    handle: undefined,
    queuedMessages: [],
    transcript: createTranscript(),
    deliveredAnswer: undefined,
    restored: false,
  };
}

describe("buildCallReport", () => {
  it("parallel: header with the completed count; answers only for completed runs", () => {
    const runs = [
      run("s1", "worker", "completed", { answer: "the answer", model: "zai/glm-5" }),
      run("s2", "reviewer", "stopped", {}),
      run("s3", "worker", "failed", { error: "Subagent timed out after 10800s" }),
    ];
    expect(buildCallReport(call("parallel", ["s1", "s2", "s3"]), runs)).toBe(
      [
        "Subagent call c1 finished: 1/3 completed.",
        "=== s1 worker · completed · zai/glm-5 ===\nsession: /sessions/s1.jsonl\nthe answer",
        "=== s2 reviewer · stopped ===\nsession: /sessions/s2.jsonl",
        "=== s3 worker · failed: Subagent timed out after 10800s ===\nsession: /sessions/s3.jsonl",
      ].join("\n\n"),
    );
  });

  it("chain stopped: only the last executed step would carry an answer; skipped steps have no session", () => {
    const runs = [
      run("s1", "planner", "completed", { answer: "plan", model: "zai/glm-5" }),
      run("s2", "worker", "failed", { error: "boom" }),
      run("s3", "reviewer", "skipped", {}),
    ];
    expect(buildCallReport(call("chain", ["s1", "s2", "s3"]), runs)).toBe(
      [
        "Subagent call c1 finished: chain stopped at step 2/3.",
        "=== s1 planner · completed · zai/glm-5 ===\nsession: /sessions/s1.jsonl",
        "=== s2 worker · failed: boom ===\nsession: /sessions/s2.jsonl",
        "=== s3 reviewer · skipped ===",
      ].join("\n\n"),
    );
  });

  it("chain completed: the last step's answer only", () => {
    const runs = [
      run("s1", "planner", "completed", { answer: "plan", model: "m/a" }),
      run("s2", "worker", "completed", { answer: "built", model: "m/b" }),
    ];
    const text = buildCallReport(call("chain", ["s1", "s2"]), runs);
    expect(text.startsWith("Subagent call c1 finished: 2/2 completed.")).toBe(true);
    expect(text).not.toContain("plan\n");
    expect(text.endsWith("session: /sessions/s2.jsonl\nbuilt")).toBe(true);
  });

  it("a run that never started reports no session line; an empty answer reads (no output)", () => {
    const runs = [
      run("s1", "ghost", "failed", { error: 'Unknown agent: "ghost".', started: false }),
      run("s2", "worker", "completed", { answer: "", model: "m/a" }),
    ];
    const text = buildCallReport(call("parallel", ["s1", "s2"]), runs);
    expect(text).toContain('=== s1 ghost · failed: Unknown agent: "ghost". ===\n\n');
    expect(text).toContain("=== s2 worker · completed · m/a ===\nsession: /sessions/s2.jsonl\n(no output)");
  });
});

describe("describeModel", () => {
  it("names pi's default when no model was resolved", () => {
    expect(describeModel(undefined, NOT_IGNORED)).toBe("(pi default)");
  });

  it("appends why a requested model was ignored", () => {
    expect(describeModel("zai/glm-5", { requested: "foo/bar", reason: "not-allowed" })).toBe(
      "zai/glm-5 (requested foo/bar ignored: not in allowed models)",
    );
    expect(describeModel("zai/glm-5", { requested: "x/y", reason: "unknown" })).toContain("ignored: unknown model");
    expect(describeModel("zai/glm-5", { requested: "x/y", reason: "pinned" })).toContain("ignored: set by user config");
    expect(describeModel("zai/glm-5", { requested: "x/y", reason: "disabled" })).toContain(
      "ignored: model override is disabled",
    );
  });
});
