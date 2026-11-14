// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * Chat rendering for background calls: the static tool row of a started call, and the follow-up
 * report message (one row per run; final answers when expanded).
 */

import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import {
  formatDuration,
  formatTokens,
  getStatusColor,
  getStatusIcon,
  getTermWidth,
  truncateThemedLine,
} from "./rendering.js";
import type { ReportDetails, ReportRunSummary } from "./report.js";
import type { BackgroundStartDetails, ThemeLike } from "./types.js";

/** Markdown left padding for a run's answer (aligned under the row text). */
const ANSWER_INDENT = 3;
/** Markdown vertical padding: none. */
const NO_VERTICAL_PADDING = 0;

/** `3⟳ · ↑12k ↓2k · $0.0123 · 00:03:12` — the stats of a completed run. */
function runStats(run: ReportRunSummary): string[] {
  const parts: string[] = [];
  const usage = run.usage;
  if (usage?.turns) parts.push(`${usage.turns}⟳`);
  const io: string[] = [];
  if (usage?.input) io.push(`↑${formatTokens(usage.input)}`);
  if (usage?.output) io.push(`↓${formatTokens(usage.output)}`);
  if (io.length > 0) parts.push(io.join(" "));
  if (usage?.cost) parts.push(`$${usage.cost.toFixed(4)}`);
  if (run.elapsedMs !== undefined) parts.push(formatDuration(run.elapsedMs));
  return parts;
}

function runRow(run: ReportRunSummary, theme: ThemeLike): string {
  const icon = theme.fg(getStatusColor(run.status), getStatusIcon(run.status, "▶"));
  const name = `${theme.fg("toolTitle", theme.bold(run.agent))} ${theme.fg("dim", run.id)}`;
  let rest: string[];
  switch (run.status) {
    case "completed":
      rest = [run.model ?? "(pi default)", ...runStats(run)].map((p) => theme.fg("dim", p));
      break;
    case "failed":
      rest = [theme.fg("error", run.error ? `failed: ${run.error}` : "failed")];
      break;
    default:
      rest = [theme.fg("dim", run.status)];
  }
  return truncateThemedLine(` ${icon} ${[name, ...rest].join(" · ")}`, getTermWidth());
}

/** Render a delivered report: header with the outcome, one row per run, and (expanded) the final
 *  answers. */
export function renderReportMessage(details: ReportDetails, expanded: boolean, theme: ThemeLike): Container {
  const container = new Container();
  const allCompleted = details.runs.every((r) => r.status === "completed");
  const header = details.forwarded
    ? theme.fg(
        "toolTitle",
        theme.bold(`The user forwarded the report of subagent ${details.runs[0]?.id ?? ""} from the subagents panel.`),
      )
    : `${theme.fg("toolTitle", theme.bold(`Subagent call ${details.callId}`))} · ${theme.fg(allCompleted ? "success" : "warning", details.outcome)}`;
  container.addChild(new Text(header, 0, 0));
  let hasAnswers = false;
  for (const run of details.runs) {
    container.addChild(new Text(runRow(run, theme), 0, 0));
    if (run.finalAnswer) {
      hasAnswers = true;
      if (expanded) {
        container.addChild(new Markdown(run.finalAnswer, ANSWER_INDENT, NO_VERTICAL_PADDING, getMarkdownTheme()));
      }
    }
  }
  if (!expanded && hasAnswers) container.addChild(new Text(theme.fg("muted", "(Ctrl+O to expand)"), 0, 0));
  return container;
}

/** Render the tool row of a background call: what was started (static — live state is in the
 *  widget and the subagents panel). */
export function renderBackgroundStart(started: BackgroundStartDetails, theme: ThemeLike): Container {
  const container = new Container();
  const count = `${started.runs.length} ${started.runs.length === 1 ? "subagent" : "subagents"}`;
  container.addChild(
    new Text(
      `${theme.fg("toolTitle", theme.bold(`Background call ${started.callId}`))} · ${theme.fg("dim", `${count} · report will follow`)}`,
      0,
      0,
    ),
  );
  for (const run of started.runs) {
    const line = ` ${theme.fg("accent", "▸")} ${theme.fg("toolTitle", theme.bold(run.agent))} ${theme.fg("dim", run.id)} · ${theme.fg("dim", run.model)}`;
    container.addChild(new Text(truncateThemedLine(line, getTermWidth()), 0, 0));
  }
  return container;
}
