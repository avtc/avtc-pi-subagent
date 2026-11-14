// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * Agent-facing text for a finished subagent call — used both as the inline result of a
 * foreground call and as the follow-up report of a background call.
 *
 * Only final answers are reported (never partial streamed output). A run that did not complete
 * reports its status, the reason when it failed, and its session file (when it started), so the
 * calling agent can inspect the session itself.
 */

import type { IgnoredModelRequest, ModelIgnoredReason } from "./model-resolution.js";
import { stripControlChars } from "./rendering.js";
import type { RunStatus, SubagentCall, SubagentRun } from "./run-registry.js";
import type { ExecutionMode, SingleResult, UsageStats } from "./types.js";

/** Max characters of a failure reason shown in a run header. */
const FAILURE_REASON_MAX = 500;

const IGNORED_REASON_TEXT: Record<ModelIgnoredReason, string> = {
  "not-allowed": "not in allowed models",
  unknown: "unknown model",
  pinned: "set by user config",
  disabled: "model override is disabled",
};

/** The model label for a run: the model (or pi's default) plus why a requested model was ignored. */
export function describeModel(model: string | undefined, ignored: IgnoredModelRequest | undefined): string {
  const name = model ?? "(pi default)";
  return ignored ? `${name} (requested ${ignored.requested} ignored: ${IGNORED_REASON_TEXT[ignored.reason]})` : name;
}

/**
 * Concise failure reason: `errorMessage`, else `stderr` — never `output` (partial text is not
 * reported). Sanitized at this consumption boundary (child stderr accumulates raw), flattened to
 * one line, and capped, so a crash's stack trace explains the failure without swamping the report.
 */
export function failureReason(result: SingleResult): string {
  const raw = result.errorMessage || result.stderr || "";
  const flat = raw
    .split("\n")
    .map((line) => stripControlChars(line).trim())
    .filter((line) => line.length > 0)
    .join(" ");
  return flat.length > FAILURE_REASON_MAX ? `${flat.slice(0, FAILURE_REASON_MAX)}…` : flat;
}

function runBlock(run: SubagentRun, withAnswer: boolean): string {
  const label = `${run.id} ${run.agent}`;
  const session = run.started ? [`session: ${run.sessionFile}`] : [];
  switch (run.status) {
    case "completed": {
      const model = describeModel(run.result?.model ?? run.model, run.modelIgnored);
      const answer = withAnswer ? [run.result?.finalAnswer || "(no output)"] : [];
      return [`=== ${label} · completed · ${model} ===`, ...session, ...answer].join("\n");
    }
    case "failed": {
      const reason = run.result ? failureReason(run.result) : "";
      return [`=== ${label} · failed${reason ? `: ${reason}` : ""} ===`, ...session].join("\n");
    }
    case "skipped":
      return `=== ${label} · skipped ===`;
    default:
      return [`=== ${label} · ${run.status} ===`, ...session].join("\n");
  }
}

/** Outcome of a finished call: `<n>/<total> completed`, or where a chain stopped. */
function callOutcome(call: SubagentCall, runs: readonly SubagentRun[]): string {
  const total = runs.length;
  const firstIncomplete = runs.findIndex((r) => r.status !== "completed");
  if (call.mode === "chain" && firstIncomplete >= 0) return `chain stopped at step ${firstIncomplete + 1}/${total}`;
  return `${runs.filter((r) => r.status === "completed").length}/${total} completed`;
}

/** Report text for a finished call: a header with the outcome, then one block per run. In a chain
 *  only the last executed step carries its answer (earlier answers were piped via `{previous}`). */
export function buildCallReport(call: SubagentCall, runs: readonly SubagentRun[]): string {
  const lastExecuted = call.mode === "chain" ? runs.findLastIndex((r) => r.status !== "skipped") : -1;
  const blocks = runs.map((run, i) => runBlock(run, call.mode !== "chain" || i === lastExecuted));
  return [`Subagent call ${call.id} finished: ${callOutcome(call, runs)}.`, ...blocks].join("\n\n");
}

/** Immediate result of a background call: ids, models, and session files of the started runs. */
export function buildStartedText(call: SubagentCall, runs: readonly SubagentRun[]): string {
  const count = `${runs.length} ${runs.length === 1 ? "subagent" : "subagents"}`;
  const lines = runs.map(
    (run) =>
      `- ${run.id} ${run.agent} · model ${describeModel(run.model, run.modelIgnored)} · session: ${run.sessionFile}`,
  );
  return [
    `Started in background: call ${call.id} (${count}). A single report for this call arrives as a follow-up message when all its subagents finish. Do not poll or wait: continue with independent work or end your turn.`,
    ...lines,
  ].join("\n");
}

/** One run of a delivered report, as rendered in the chat. */
export interface ReportRunSummary {
  id: string;
  agent: string;
  status: RunStatus;
  model: string | undefined;
  usage: UsageStats | undefined;
  elapsedMs: number | undefined;
  finalAnswer: string | undefined;
  error: string | undefined;
}

/** Structured details of a delivered report (persisted with the message; kept small). */
export interface ReportDetails {
  callId: string;
  mode: ExecutionMode;
  outcome: string;
  runs: ReportRunSummary[];
}

/** Details for the report message renderer. */
export function buildReportDetails(call: SubagentCall, runs: readonly SubagentRun[]): ReportDetails {
  return {
    callId: call.id,
    mode: call.mode,
    outcome: callOutcome(call, runs),
    runs: runs.map((run) => {
      const r = run.result;
      return {
        id: run.id,
        agent: run.agent,
        status: run.status,
        model: r?.model ?? run.model,
        usage: r?.usage,
        elapsedMs: r?.startTime !== undefined && r.endTime !== undefined ? r.endTime - r.startTime : undefined,
        finalAnswer: run.status === "completed" ? r?.finalAnswer : undefined,
        error: run.status === "failed" && r ? failureReason(r) : undefined,
      };
    }),
  };
}
