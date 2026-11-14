// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * The subagents panel (overlay): a list of the session's calls and runs drawn with the collapsed
 * progress renderer, and a detail view of one run drawn with the expanded renderer. From either
 * view the user can stop a run; from the detail view also steer it (RPC, while running).
 */

import { type Component, Input, matchesKey, type TUI, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isTerminal } from "./dispatch.js";
import { createPlaceholderResult } from "./progress-tracking.js";
import {
  aggregateUsage,
  CHILD_DEPTH,
  classifyResults,
  DEFAULT_DEPTH,
  DEFAULT_PARENT_PREFIX,
  getTotalElapsedMs,
  HEADER_VISIBLE,
  NO_COLLAPSED_TOOL_LIMIT,
  pushAggregateIoParts,
  renderAgentProgress,
  renderCompactAgentProgress,
} from "./rendering.js";
import {
  getRun,
  listCalls,
  onRegistryChange,
  type RunStatus,
  runsOf,
  type SubagentCall,
  type SubagentRun,
} from "./run-registry.js";
import type { TranscriptView } from "./transcript-view.js";
import type { AgentProgress, SingleResult, ThemeLike } from "./types.js";

/** Live refresh while the panel is open (elapsed times, streaming text). */
const REFRESH_MS = 1_000;
/** How long a transient note (sent / failure) stays in the footer. */
const FLASH_MS = 2_500;
/** Share of the terminal height the panel may use (matches the overlay's maxHeight). */
const HEIGHT_SHARE = 0.85;
/** Lines used by the title, the two separators, and the footer. */
const CHROME_LINES = 4;
const MIN_BODY_LINES = 4;
const EXPANDED = true;

/** Map a run status to the progress status the renderers understand. */
function progressStatus(status: RunStatus): AgentProgress["status"] {
  return status === "queued" ? "pending" : status;
}

/** A run as the renderers expect it: its live result (or a placeholder before it starts), with
 *  the registry status for not-yet-started / skipped runs and the run id as the display label. */
function displayResult(run: SubagentRun): SingleResult {
  const base =
    run.result ?? createPlaceholderResult({ agent: run.agent, task: run.task, model: run.model, exitCode: -1 });
  // A started child that has not streamed anything yet still renders as running.
  const live = run.result && run.status !== "skipped" ? base.progress.status : progressStatus(run.status);
  const status = run.status === "running" && live === "pending" ? "running" : live;
  return { ...base, progress: { ...base.progress, status, label: run.id } };
}

function callHeader(call: SubagentCall, runs: SubagentRun[], theme: ThemeLike): string {
  const results = runs.map(displayResult);
  const { successCount, failCount, isRunning } = classifyResults(results);
  const icon = isRunning
    ? theme.fg("accent", "▶")
    : failCount > 0
      ? theme.fg("warning", "◐")
      : theme.fg("success", "✓");
  const parts = [
    `${icon} ${theme.fg("toolTitle", theme.bold(call.mode))}`,
    theme.fg("accent", `${successCount}/${runs.length}`),
  ];
  pushAggregateIoParts(parts, aggregateUsage(results), getTotalElapsedMs(results), theme);
  parts.push(theme.fg("dim", call.id), theme.fg("dim", call.background ? "background" : "foreground"));
  return parts.join(" · ");
}

/** A run row of the list, keyed by call + run (a continued run is listed under each call). */
interface ListEntry {
  key: string;
  runId: string;
  firstLine: number;
}

/** The listed rows in display order (newest call first), without rendering them. */
function listedRows(): Array<{ call: SubagentCall; runs: SubagentRun[] }> {
  return listCalls()
    .reverse()
    .map((call) => ({ call, runs: runsOf(call) }))
    .filter((row) => row.runs.length > 0);
}

function rowKey(call: SubagentCall, run: SubagentRun): string {
  return `${call.id}/${run.id}`;
}

/** Row keys in display order. */
function listedKeys(): string[] {
  return listedRows().flatMap(({ call, runs }) => runs.map((run) => rowKey(call, run)));
}

export class SubagentsPanel implements Component {
  private view: "list" | "detail" = "list";
  /** Detail view mode: the expanded progress render, or the full transcript. */
  private detailMode: "progress" | "full" = "progress";
  /** The selected row (call + run), kept stable while new calls appear above it. */
  private selectedKey: string | null = null;
  private listScroll = 0;
  private detailRunId: string | null = null;
  private detailScroll = 0;
  private following = true;
  private confirmStop: string | null = null;
  private steerInput: Input | null = null;
  private flash: { text: string; until: number } | null = null;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly tui: TUI,
    private readonly theme: ThemeLike,
    private readonly transcriptView: TranscriptView,
    private readonly close: () => void,
  ) {
    this.timer = setInterval(() => this.tui.requestRender(), REFRESH_MS);
    this.timer.unref?.();
    this.unsubscribe = onRegistryChange(() => this.tui.requestRender());
  }

  dispose(): void {
    clearInterval(this.timer);
    this.unsubscribe();
  }

  invalidate(): void {}

  // ── rendering ────────────────────────────────────────────────────────────

  private bodyHeight(): number {
    return Math.max(MIN_BODY_LINES, Math.floor(this.tui.terminal.rows * HEIGHT_SHARE) - CHROME_LINES);
  }

  render(width: number): string[] {
    const t = this.theme;
    const clip = (line: string) => truncateToWidth(line, width);
    const separator = t.fg("dim", "─".repeat(Math.max(1, width)));
    const body = this.view === "detail" ? this.renderDetail(width) : this.renderList(width);
    const footer = this.footer(width);
    return [clip(t.fg("toolTitle", t.bold("Subagents"))), separator, ...body.map(clip), separator, ...footer.map(clip)];
  }

  private listEntries(width: number): { lines: string[]; entries: ListEntry[] } {
    const lines: string[] = [];
    const entries: ListEntry[] = [];
    const keys = listedKeys();
    const selected = this.selectedKey && keys.includes(this.selectedKey) ? this.selectedKey : keys[0];
    this.selectedKey = selected ?? null;
    for (const { call, runs } of listedRows()) {
      if (lines.length > 0) lines.push("");
      lines.push(callHeader(call, runs, this.theme));
      runs.forEach((run, i) => {
        const rendered = renderCompactAgentProgress(
          displayResult(run),
          this.theme,
          CHILD_DEPTH,
          i === runs.length - 1,
          DEFAULT_PARENT_PREFIX,
        ).render(width - 2);
        const shown = isTerminal(run) ? rendered.slice(0, 1) : rendered;
        const key = rowKey(call, run);
        const marker = key === selected ? this.theme.fg("accent", "› ") : "  ";
        entries.push({ key, runId: run.id, firstLine: lines.length });
        shown.forEach((line, j) => {
          lines.push(`${j === 0 ? marker : "  "}${line}`);
        });
      });
    }
    return { lines, entries };
  }

  private renderList(width: number): string[] {
    const { lines, entries } = this.listEntries(width);
    if (entries.length === 0) return [this.theme.fg("dim", "No subagents in this session.")];
    const height = this.bodyHeight();
    const focus = (entries.find((e) => e.key === this.selectedKey) ?? entries[0]).firstLine;
    if (focus < this.listScroll) this.listScroll = focus;
    if (focus >= this.listScroll + height) this.listScroll = focus - height + 1;
    this.listScroll = Math.max(0, Math.min(this.listScroll, Math.max(0, lines.length - height)));
    return lines.slice(this.listScroll, this.listScroll + height);
  }

  private detailRun(): SubagentRun | undefined {
    return this.detailRunId ? getRun(this.detailRunId) : undefined;
  }

  private renderDetail(width: number): string[] {
    const run = this.detailRun();
    if (!run) return [];
    const result = displayResult(run);
    const rendered = renderAgentProgress(
      result,
      this.theme,
      EXPANDED,
      DEFAULT_DEPTH,
      HEADER_VISIBLE,
      NO_COLLAPSED_TOOL_LIMIT,
    ).render(width);
    const session = wrapTextWithAnsi(this.theme.fg("dim", `session: ${run.sessionFile}`), width);
    const body = this.detailMode === "full" ? this.transcriptView.render(run, width, this.theme) : rendered.slice(1);
    const lines = [rendered[0] ?? "", ...session, ...body];
    if (run.status === "queued")
      lines.push(this.theme.fg("dim", "Queued — waiting for a free slot (concurrency limit)."));
    else if (
      run.status === "running" &&
      result.progress.toolCount === 0 &&
      !result.output &&
      !result.progress.lastThinking
    ) {
      lines.push(this.theme.fg("dim", "Waiting for the session to start…"));
    }
    const height = this.bodyHeight();
    const maxScroll = Math.max(0, lines.length - height);
    if (this.following) this.detailScroll = maxScroll;
    this.detailScroll = Math.max(0, Math.min(this.detailScroll, maxScroll));
    return lines.slice(this.detailScroll, this.detailScroll + height);
  }

  private footer(width: number): string[] {
    const t = this.theme;
    if (this.steerInput) {
      return [...this.steerInput.render(width), t.fg("dim", "enter send · esc cancel")];
    }
    if (this.flash && Date.now() < this.flash.until) return [this.flash.text];
    this.flash = null;
    if (this.confirmStop) {
      const run = getRun(this.confirmStop);
      return [t.fg("warning", `Press x again to stop ${run?.agent ?? ""} ${this.confirmStop}`)];
    }
    if (this.view === "list") return [t.fg("dim", "↑↓ select · enter open · x stop · esc close")];
    const run = this.detailRun();
    const hints = [this.following ? "following" : "paused — end to follow", "↑↓ PgUp PgDn scroll"];
    if (this.detailMode === "full") hints.push("ctrl+o expand", "t progress");
    else hints.push("t transcript");
    if (run && this.canSteer(run)) hints.push("s steer");
    if (run && !isTerminal(run)) hints.push("x stop");
    hints.push("esc back");
    return [t.fg("dim", hints.join(" · "))];
  }

  // ── actions ──────────────────────────────────────────────────────────────

  private canSteer(run: SubagentRun): boolean {
    return run.status === "running" && run.handle?.spawnMode === "rpc";
  }

  private note(text: string): void {
    this.flash = { text, until: Date.now() + FLASH_MS };
  }

  private selectedRunId(): string | undefined {
    const keys = listedKeys();
    const key = this.selectedKey && keys.includes(this.selectedKey) ? this.selectedKey : keys[0];
    return key?.slice(key.indexOf("/") + 1);
  }

  /** Move the selection by `delta` rows (clamped). */
  private moveSelection(delta: number): void {
    const keys = listedKeys();
    if (keys.length === 0) return;
    const current = this.selectedKey ? keys.indexOf(this.selectedKey) : 0;
    const next = Math.max(0, Math.min(keys.length - 1, (current < 0 ? 0 : current) + delta));
    this.selectedKey = keys[next];
  }

  private stop(runId: string): void {
    const run = getRun(runId);
    if (!run || isTerminal(run)) {
      this.note(this.theme.fg("error", `Could not stop ${runId}: ${run ? run.status : "unknown id"}`));
      return;
    }
    run.stopRequested = true;
    run.handle?.stop();
  }

  private startSteer(run: SubagentRun): void {
    const input = new Input({ prompt: `Steer ${run.id}: ` });
    input.focused = true;
    input.onEscape = () => {
      this.steerInput = null;
    };
    input.onSubmit = (text) => {
      this.steerInput = null;
      if (!text.trim()) return;
      const current = getRun(run.id);
      if (current && this.canSteer(current) && current.handle?.steer(text))
        this.note(this.theme.fg("success", "Sent."));
      else this.note(this.theme.fg("error", `Could not send to ${run.id}: ${current ? current.status : "unknown id"}`));
    };
    this.steerInput = input;
  }

  /** Second `x` on the same run stops it; any other key cancels the confirmation. */
  private handleStopKey(runId: string | undefined): void {
    if (!runId) return;
    if (this.confirmStop === runId) {
      this.confirmStop = null;
      this.stop(runId);
      return;
    }
    const run = getRun(runId);
    if (run && !isTerminal(run)) this.confirmStop = runId;
  }

  handleInput(data: string): void {
    if (this.steerInput) {
      this.steerInput.handleInput(data);
      this.tui.requestRender();
      return;
    }
    const pendingStop = this.confirmStop;
    this.confirmStop = null;
    if (this.view === "list") this.handleListInput(data, pendingStop);
    else this.handleDetailInput(data, pendingStop);
    this.tui.requestRender();
  }

  private handleListInput(data: string, pendingStop: string | null): void {
    if (matchesKey(data, "escape")) {
      this.close();
      return;
    }
    if (matchesKey(data, "up")) this.moveSelection(-1);
    else if (matchesKey(data, "down")) this.moveSelection(1);
    else if (matchesKey(data, "enter")) {
      const runId = this.selectedRunId();
      if (runId) {
        this.view = "detail";
        this.detailRunId = runId;
        this.following = true;
      }
    } else if (matchesKey(data, "x")) {
      this.confirmStop = pendingStop;
      this.handleStopKey(this.selectedRunId());
    }
  }

  private handleDetailInput(data: string, pendingStop: string | null): void {
    const run = this.detailRun();
    if (matchesKey(data, "escape") || !run) {
      this.view = "list";
      this.detailRunId = null;
      return;
    }
    const page = Math.max(1, this.bodyHeight() - 1);
    if (matchesKey(data, "up")) this.scrollBy(-1);
    else if (matchesKey(data, "down")) this.scrollBy(1);
    else if (matchesKey(data, "pageUp")) this.scrollBy(-page);
    else if (matchesKey(data, "pageDown")) this.scrollBy(page);
    else if (matchesKey(data, "end")) this.following = true;
    else if (matchesKey(data, "t")) this.detailMode = this.detailMode === "full" ? "progress" : "full";
    else if (matchesKey(data, "ctrl+o") && this.detailMode === "full") this.transcriptView.toggleExpanded();
    else if (matchesKey(data, "s") && this.canSteer(run)) this.startSteer(run);
    else if (matchesKey(data, "x")) {
      this.confirmStop = pendingStop;
      this.handleStopKey(run.id);
    }
  }

  private scrollBy(delta: number): void {
    this.following = false;
    this.detailScroll = Math.max(0, this.detailScroll + delta);
  }
}
