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
import type { SubagentCall, SubagentRun } from "./run-registry.js";
import type { SingleResult } from "./types.js";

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

/** Report text for a finished call: a header with the outcome, then one block per run. In a chain
 *  only the last executed step carries its answer (earlier answers were piped via `{previous}`). */
export function buildCallReport(call: SubagentCall, runs: readonly SubagentRun[]): string {
  const total = runs.length;
  const completed = runs.filter((r) => r.status === "completed").length;
  const firstIncomplete = runs.findIndex((r) => r.status !== "completed");
  const outcome =
    call.mode === "chain" && firstIncomplete >= 0
      ? `chain stopped at step ${firstIncomplete + 1}/${total}.`
      : `${completed}/${total} completed.`;
  const lastExecuted = call.mode === "chain" ? runs.findLastIndex((r) => r.status !== "skipped") : -1;
  const blocks = runs.map((run, i) => runBlock(run, call.mode !== "chain" || i === lastExecuted));
  return [`Subagent call ${call.id} finished: ${outcome}`, ...blocks].join("\n\n");
}
