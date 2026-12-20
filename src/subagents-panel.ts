// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * The subagents panel (overlay): a list of the session's calls and runs drawn with the collapsed
 * progress renderer, and a detail view of one run drawn with the expanded renderer. From either
 * view the user can stop a run; from the detail view also steer it (RPC while running, or while it
 * is queued).
 */

import {
  type Component,
  Input,
  matchesKey,
  Text,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { canContinue, type PanelActions } from "./panel-actions.js";
import { createPlaceholderResult } from "./progress-tracking.js";
import {
  agentName,
  CHILD_DEPTH,
  compactHeaderLine,
  DEFAULT_DEPTH,
  DEFAULT_PARENT_PREFIX,
  getSpinnerFrame,
  getStatusColor,
  getStatusIcon,
  HEADER_VISIBLE,
  multiAgentHeaderParts,
  NO_COLLAPSED_TOOL_LIMIT,
  pushUsageParts,
  renderAgentProgress,
  renderCompactAgentProgress,
  runElapsedMs,
} from "./rendering.js";
import { wasReported } from "./report.js";
import { loadRestoredTranscript } from "./run-records.js";
import {
  activeRuns,
  canSteer,
  getCall,
  getRun,
  isTerminal,
  listCalls,
  listRuns,
  onRegistryChange,
  type RunStatus,
  requestStop,
  runsOf,
  type SubagentCall,
  type SubagentRun,
  steerRun,
} from "./run-registry.js";
import type { TranscriptView } from "./transcript-view.js";
import type { AgentProgress, SingleResult, ThemeLike } from "./types.js";

/** Live refresh while the panel is open (elapsed times, streaming text). */
const REFRESH_MS = 1_000;
/** How long a transient note (sent / failure) stays in the footer. */
const FLASH_MS = 2_500;
/** Share of the terminal height the panel may use (matches the overlay's maxHeight). */
const HEIGHT_SHARE = 0.85;
/** Frame lines around the body and the footer: top border (with the title), separator, bottom border. */
const FRAME_LINES = 3;
/** Columns the frame takes from each line: `│ ` and ` │`. */
const FRAME_COLUMNS = 4;
/** Columns of the selection marker in front of each list row. */
const MARKER_COLUMNS = 2;
const MIN_BODY_LINES = 4;
const EXPANDED = true;
const QUEUED_SUFFIX = " · queued";

/** Map a run status to the progress status the renderers understand. */
function progressStatus(status: RunStatus): AgentProgress["status"] {
  return status === "queued" ? "pending" : status;
}

/** A run as the renderers expect it: its live result (or a placeholder before it starts), with
 *  the registry status for not-yet-started / skipped runs and the run id as the display label. */
export function displayResult(run: SubagentRun): SingleResult {
  const base =
    run.result ?? createPlaceholderResult({ agent: run.agent, task: run.task, model: run.model, exitCode: -1 });
  // A started child that has not streamed anything yet still renders as running.
  const live = run.result && run.status !== "skipped" ? base.progress.status : progressStatus(run.status);
  const status = run.status === "running" && live === "pending" ? "running" : live;
  // A run that never started has no elapsed time.
  const startTime = run.result ? base.startTime : undefined;
  return { ...base, startTime, progress: { ...base.progress, status, label: run.id } };
}

function callHeader(call: SubagentCall, runs: SubagentRun[], theme: ThemeLike): string {
  const parts = multiAgentHeaderParts(runs.map(displayResult), call.mode, theme);
  parts.push(theme.fg("dim", call.id), theme.fg("dim", call.background ? "background" : "foreground"));
  return parts.join(" · ");
}

/** Whether anything shown can change without a registry event (live progress, elapsed time). */
function anyRunning(): boolean {
  return listRuns().some((run) => run.status === "running");
}

/** A selectable row of the list: a call header (key = call id) or a run (key = call id + run id —
 *  a continued run is listed under each call). */
interface ListEntry {
  key: string;
  firstLine: number;
}

/** The listed rows in display order, without rendering them: active calls (a run still running or
 *  queued) first in start order, then finished calls, the most recent first. A run is listed once,
 *  under the call that drives it now (a continued session's progress carries over), so a call whose
 *  runs were all continued elsewhere is not listed. */
function listedRows(): Array<{ call: SubagentCall; runs: SubagentRun[] }> {
  const rows = listCalls()
    .map((call) => ({ call, runs: runsOf(call).filter((run) => !call.snapshots.has(run.id)) }))
    .filter((row) => row.runs.length > 0);
  const active = rows.filter((row) => row.runs.some((run) => !isTerminal(run)));
  const finished = rows.filter((row) => row.runs.every(isTerminal)).reverse();
  return [...active, ...finished];
}

function rowKey(call: SubagentCall, run: SubagentRun): string {
  return `${call.id}/${run.id}`;
}

/** The run a row key selects (none for a call header). */
function runIdOf(key: string): string | undefined {
  const slash = key.indexOf("/");
  return slash < 0 ? undefined : key.slice(slash + 1);
}

const NO_PADDING = 0;
const LAST_ROW_BRANCH = "└ ";
const OTHER_ROW_BRANCH = "├ ";

/** The one line a finished run shows in the list: the header of its compact render, exactly as the
 *  whole render draws it (its tool and message lines are not needed for a run that is done). */
export function finishedRunLine(run: SubagentRun, theme: ThemeLike, isLast: boolean, width: number): string {
  const header = compactHeaderLine(displayResult(run), theme, isLast ? LAST_ROW_BRANCH : OTHER_ROW_BRANCH, width);
  return new Text(header, NO_PADDING, NO_PADDING).render(width)[0] ?? "";
}

/** A finished run's line and what it was computed from. */
interface FinishedLine {
  result: SingleResult | undefined;
  status: RunStatus;
  isLast: boolean;
  width: number;
  line: string;
}

/** Row keys in display order: each call header, then its runs. */
function listedKeys(): string[] {
  return listedRows().flatMap(({ call, runs }) => [call.id, ...runs.map((run) => rowKey(call, run))]);
}

/** The selected key if it is still listed, else the first run (a header opens nothing). */
function effectiveKey(selected: string | null, keys: readonly string[]): string | undefined {
  if (selected && keys.includes(selected)) return selected;
  return keys.find((key) => runIdOf(key) !== undefined) ?? keys[0];
}

const plural = (n: number) => `${n} ${n === 1 ? "subagent" : "subagents"}`;

export class SubagentsPanel implements Component {
  private view: "list" | "detail" = "list";
  /** Detail view mode: the expanded progress render, or the full transcript. */
  private detailMode: "progress" | "full" = "progress";
  /** The selected row (call + run), kept stable while new calls appear above it. */
  private selectedKey: string | null = null;
  private listScroll = 0;
  private detailRunId: string | null = null;
  private detailScroll = 0;
  /** Body height of the last render (the page size for PgUp / PgDn). */
  private bodyRows = MIN_BODY_LINES;
  /** List rows of the last render, with their line positions (for PgUp / PgDn in the list). */
  private lastEntries: ListEntry[] = [];
  private following = true;
  private confirmStop: string | null = null;
  /** The call whose remaining runs a second `x` on its header stops. */
  private confirmCallStop: string | null = null;
  /** The run whose already-sent report a second `r` sends again. */
  private confirmReport: string | null = null;
  /** The open text input (steer / continue), with its submit hint. */
  private steerInput: Input | null = null;
  private flash: { text: string; until: number } | null = null;
  /** The lines of finished runs whose elapsed time is final, kept between frames until the registry,
   *  the width, or the run's place in its call changes. */
  private readonly finishedLines = new Map<string, FinishedLine>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly tui: TUI,
    private readonly theme: ThemeLike,
    private readonly transcriptView: TranscriptView,
    private readonly actions: PanelActions,
    private readonly close: () => void,
  ) {
    this.timer = setInterval(() => {
      if (anyRunning() || this.flash) this.tui.requestRender();
    }, REFRESH_MS);
    this.timer.unref?.();
    this.unsubscribe = onRegistryChange(() => {
      this.finishedLines.clear();
      this.tui.requestRender();
    });
  }

  dispose(): void {
    clearInterval(this.timer);
    this.unsubscribe();
    this.finishedLines.clear();
  }

  invalidate(): void {}

  // ── rendering ────────────────────────────────────────────────────────────

  render(width: number): string[] {
    const t = this.theme;
    const inner = Math.max(1, width - FRAME_COLUMNS);
    const footer = this.footer(inner);
    const available = Math.floor(this.tui.terminal.rows * HEIGHT_SHARE) - FRAME_LINES - footer.length;
    this.bodyRows = Math.max(MIN_BODY_LINES, available);
    const body = this.view === "detail" ? this.renderDetail(inner) : this.renderList(inner);
    const border = (text: string) => t.fg("border", text);
    const row = (line: string) => {
      const clipped = truncateToWidth(line, inner);
      return `${border("│")} ${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))} ${border("│")}`;
    };
    const title = ` ${t.fg("toolTitle", t.bold("Subagents"))} `;
    const top = `${border("╭─")}${title}${border(`${"─".repeat(Math.max(0, width - 3 - visibleWidth(title)))}╮`)}`;
    const rule = (left: string, right: string) => border(`${left}${"─".repeat(Math.max(0, width - 2))}${right}`);
    return [truncateToWidth(top, width), ...body.map(row), rule("├", "┤"), ...footer.map(row), rule("╰", "╯")];
  }

  private listEntries(width: number): { lines: string[]; entries: ListEntry[] } {
    const lines: string[] = [];
    const entries: ListEntry[] = [];
    const selected = effectiveKey(this.selectedKey, listedKeys());
    this.selectedKey = selected ?? null;
    const marker = (key: string) => (key === selected ? this.theme.fg("accent", "› ") : "  ");
    for (const { call, runs } of listedRows()) {
      if (lines.length > 0) lines.push("");
      entries.push({ key: call.id, firstLine: lines.length });
      lines.push(`${marker(call.id)}${callHeader(call, runs, this.theme)}`);
      runs.forEach((run, i) => {
        const isLast = i === runs.length - 1;
        const rowWidth = Math.max(1, width - MARKER_COLUMNS);
        const key = rowKey(call, run);
        let shown: readonly string[];
        if (isTerminal(run)) {
          shown = [this.finishedLine(run, isLast, rowWidth)];
        } else {
          const suffix = run.status === "queued" ? this.theme.fg("dim", QUEUED_SUFFIX) : "";
          const rendered = renderCompactAgentProgress(
            displayResult(run),
            this.theme,
            CHILD_DEPTH,
            isLast,
            DEFAULT_PARENT_PREFIX,
            Math.max(1, rowWidth - visibleWidth(suffix)),
          ).render(rowWidth);
          shown = rendered;
          // A component may hand out the same array on every render, so the suffix goes on a new
          // first line of a copied list, never into the rendered lines themselves.
          if (suffix && rendered.length > 0) {
            const first = `${rendered[0].trimEnd()}${suffix}`;
            shown = [first, ...rendered.slice(1)];
          }
        }
        entries.push({ key, firstLine: lines.length });
        shown.forEach((line, j) => {
          lines.push(`${j === 0 ? marker(key) : "  "}${line}`);
        });
      });
    }
    return { lines, entries };
  }

  /** A finished run's line, computed again only when something it shows has changed. A run whose
   *  result has no end time still shows a moving elapsed time, so it is never kept. */
  private finishedLine(run: SubagentRun, isLast: boolean, width: number): string {
    const kept = this.finishedLines.get(run.id);
    if (
      kept &&
      kept.result === run.result &&
      kept.status === run.status &&
      kept.isLast === isLast &&
      kept.width === width
    ) {
      return kept.line;
    }
    const line = finishedRunLine(run, this.theme, isLast, width);
    if (run.result?.endTime !== undefined) {
      this.finishedLines.set(run.id, { result: run.result, status: run.status, isLast, width, line });
    }
    return line;
  }

  private renderList(width: number): string[] {
    const { lines, entries } = this.listEntries(width);
    this.lastEntries = entries;
    if (entries.length === 0) return [this.theme.fg("dim", "No subagents in this session.")];
    const height = this.bodyRows;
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
    const body = this.detailMode === "full" ? this.fullBody(run, width) : rendered.slice(1);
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
    const height = this.bodyRows;
    const maxScroll = Math.max(0, lines.length - height);
    if (this.following) this.detailScroll = maxScroll;
    this.detailScroll = Math.max(0, Math.min(this.detailScroll, maxScroll));
    return lines.slice(this.detailScroll, this.detailScroll + height);
  }

  /** The run's usage so far, pinned above the detail footer (the expanded header freezes its
   *  stats while the run is running, and never shows cache reads or cost). */
  private statsLines(): string[] {
    const run = this.view === "detail" ? this.detailRun() : undefined;
    if (!run) return [];
    // The header scrolls away: lead with the run's status, agent, id, and model.
    const result = displayResult(run);
    const p = result.progress;
    const parts = [agentName(p, this.theme, getStatusColor(p.status), getStatusIcon(p.status, getSpinnerFrame()))];
    if (result.model) parts.push(this.theme.fg("dim", result.model));
    pushUsageParts(parts, result, runElapsedMs(result), this.theme);
    return [parts.join(" · ")];
  }

  /** The full view: the run's transcript (a restored run's is read from its session file). */
  private fullBody(run: SubagentRun, width: number): string[] {
    const failure = loadRestoredTranscript(run);
    if (failure) return [this.theme.fg("error", `Transcript unavailable: ${failure}`)];
    return this.transcriptView.render(run, width, this.theme);
  }

  private footer(width: number): string[] {
    return [...this.statsLines(), ...this.hintLines(width)];
  }

  private hintLines(width: number): string[] {
    const t = this.theme;
    if (this.steerInput) {
      return [...this.steerInput.render(width), t.fg("dim", "enter send · esc cancel")];
    }
    // A pending confirmation outranks a transient note.
    if (this.confirmReport) {
      return [t.fg("warning", `The report of ${this.confirmReport} was already sent — press r again to send it again`)];
    }
    if (this.confirmCallStop) {
      const call = getCall(this.confirmCallStop);
      const count = call ? activeRuns(call).length : 0;
      return [t.fg("warning", `Press x again to stop call ${this.confirmCallStop} (${plural(count)})`)];
    }
    if (this.confirmStop) {
      const run = getRun(this.confirmStop);
      return [t.fg("warning", `Press x again to stop ${run?.agent ?? ""} ${this.confirmStop}`)];
    }
    if (this.flash && Date.now() < this.flash.until) return [this.flash.text];
    this.flash = null;
    if (this.view === "list") return [t.fg("dim", "↑↓ select · enter open · x stop · esc close")];
    const run = this.detailRun();
    const hints = [this.following ? "following" : "paused — end to follow", "↑↓ PgUp PgDn Home End scroll"];
    if (this.detailMode === "full") hints.push("ctrl+o expand", "t progress");
    else hints.push("t transcript");
    if (run && canSteer(run)) hints.push("s steer");
    if (run && canContinue(run)) hints.push("c continue", "r report");
    if (run && !isTerminal(run)) hints.push("x stop");
    hints.push("esc back");
    return [t.fg("dim", hints.join(" · "))];
  }

  // ── actions ──────────────────────────────────────────────────────────────

  private note(text: string): void {
    this.flash = { text, until: Date.now() + FLASH_MS };
  }

  private selectedKeyNow(): string | undefined {
    return effectiveKey(this.selectedKey, listedKeys());
  }

  private selectedRunId(): string | undefined {
    const key = this.selectedKeyNow();
    return key ? runIdOf(key) : undefined;
  }

  /** The call whose header is selected (none when a run is). */
  private selectedCallId(): string | undefined {
    const key = this.selectedKeyNow();
    return key && runIdOf(key) === undefined ? key : undefined;
  }

  /** Move the selection by `delta` rows (clamped). */
  private moveSelection(delta: number): void {
    const keys = listedKeys();
    if (keys.length === 0) return;
    const current = this.selectedKey ? keys.indexOf(this.selectedKey) : 0;
    const next = Math.max(0, Math.min(keys.length - 1, (current < 0 ? 0 : current) + delta));
    this.selectedKey = keys[next];
  }

  /** Move the list selection about one page (by rendered lines) up or down. */
  private pageSelection(direction: number): void {
    const entries = this.lastEntries;
    if (entries.length === 0) return;
    const current = entries.find((e) => e.key === this.selectedKey) ?? entries[0];
    const target = current.firstLine + direction * Math.max(1, this.bodyRows - 1);
    const candidates =
      direction > 0 ? entries.filter((e) => e.firstLine <= target) : entries.filter((e) => e.firstLine >= target);
    const next = direction > 0 ? candidates.at(-1) : candidates[0];
    this.selectedKey = (next ?? current).key;
    if (next === current) this.moveSelection(direction);
  }

  /** Mouse wheel (pi's fullscreen mode reports it): scroll the detail view, move the list selection. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel" || !event.wheelDelta) return undefined;
    if (this.view === "list") this.moveSelection(Math.sign(event.wheelDelta));
    else this.scrollBy(event.wheelDelta);
    return { handled: true };
  }

  private stop(runId: string): void {
    const run = getRun(runId);
    if (!run || isTerminal(run)) {
      this.note(this.theme.fg("error", `Could not stop ${runId}: ${run ? run.status : "unknown id"}`));
      return;
    }
    requestStop(run);
  }

  /** Open the footer's text input; `submit` gets the non-empty text. */
  private openInput(prompt: string, submit: (text: string) => void): void {
    const input = new Input({ prompt });
    input.focused = true;
    input.onEscape = () => {
      this.steerInput = null;
    };
    input.onSubmit = (text) => {
      this.steerInput = null;
      if (text.trim()) submit(text);
    };
    this.steerInput = input;
  }

  private startSteer(run: SubagentRun): void {
    this.openInput(`Steer ${run.id}: `, (text) => {
      const current = getRun(run.id);
      const outcome = current ? steerRun(current, text) : "not-running";
      if (outcome === "sent") this.note(this.theme.fg("success", "Sent."));
      else if (outcome === "queued") this.note(this.theme.fg("success", "Queued."));
      else this.note(this.theme.fg("error", `Could not send to ${run.id}: ${current ? current.status : "unknown id"}`));
    });
  }

  /** Continue a finished / stopped run with a new message (its report joins the chat without
   *  starting the agent's turn). */
  private startContinue(run: SubagentRun): void {
    this.openInput(`Continue ${run.id}: `, (text) => {
      const outcome = this.actions.continueRun(run.id, text);
      if ("callId" in outcome) {
        this.following = true;
        this.note(this.theme.fg("success", `Continued ${run.id} in call ${outcome.callId}.`));
      } else this.note(this.theme.fg("error", `Could not continue ${run.id}: ${outcome.error}`));
    });
  }

  /** Second `x` on the same call header stops every run of the call that is still queued or
   *  running (as Esc does for a foreground call); any other key cancels the confirmation. */
  private handleCallStopKey(callId: string, pendingCallStop: string | null): void {
    const call = getCall(callId);
    if (!call) return;
    const active = activeRuns(call);
    if (pendingCallStop !== callId) {
      if (active.length > 0) this.confirmCallStop = callId;
      return;
    }
    if (active.length === 0) {
      this.note(this.theme.fg("error", `Could not stop ${callId}: finished`));
      return;
    }
    for (const run of active) requestStop(run);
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
    const pendingCallStop = this.confirmCallStop;
    this.confirmCallStop = null;
    const pendingReport = this.confirmReport;
    this.confirmReport = null;
    if (this.view === "list") this.handleListInput(data, pendingStop, pendingCallStop);
    else this.handleDetailInput(data, pendingStop, pendingReport);
    this.tui.requestRender();
  }

  private handleListInput(data: string, pendingStop: string | null, pendingCallStop: string | null): void {
    if (matchesKey(data, "escape")) {
      this.close();
      return;
    }
    if (matchesKey(data, "up")) this.moveSelection(-1);
    else if (matchesKey(data, "down")) this.moveSelection(1);
    else if (matchesKey(data, "home")) this.moveSelection(-listedKeys().length);
    else if (matchesKey(data, "end")) this.moveSelection(listedKeys().length);
    else if (matchesKey(data, "pageUp")) this.pageSelection(-1);
    else if (matchesKey(data, "pageDown")) this.pageSelection(1);
    else if (matchesKey(data, "enter")) {
      const runId = this.selectedRunId();
      if (runId) {
        this.view = "detail";
        this.detailRunId = runId;
        this.following = true;
      }
    } else if (matchesKey(data, "x")) {
      const callId = this.selectedCallId();
      if (callId) this.handleCallStopKey(callId, pendingCallStop);
      else {
        this.confirmStop = pendingStop;
        this.handleStopKey(this.selectedRunId());
      }
    }
  }

  /** Forward the run's last message to the agent; a report that already reached it needs a second `r`. */
  private handleReportKey(run: SubagentRun, pendingReport: string | null): void {
    if (wasReported(run) && pendingReport !== run.id) {
      this.confirmReport = run.id;
      return;
    }
    const failure = this.actions.forwardReport(run.id);
    if (failure) this.note(this.theme.fg("error", `Could not send the report of ${run.id}: ${failure.error}`));
    else this.note(this.theme.fg("success", "Report sent."));
  }

  private handleDetailInput(data: string, pendingStop: string | null, pendingReport: string | null): void {
    const run = this.detailRun();
    if (matchesKey(data, "escape") || !run) {
      this.view = "list";
      this.detailRunId = null;
      return;
    }
    const page = Math.max(1, this.bodyRows - 1);
    if (matchesKey(data, "up")) this.scrollBy(-1);
    else if (matchesKey(data, "down")) this.scrollBy(1);
    else if (matchesKey(data, "pageUp")) this.scrollBy(-page);
    else if (matchesKey(data, "pageDown")) this.scrollBy(page);
    else if (matchesKey(data, "end")) this.following = true;
    else if (matchesKey(data, "home")) {
      this.following = false;
      this.detailScroll = 0;
    } else if (matchesKey(data, "t")) this.detailMode = this.detailMode === "full" ? "progress" : "full";
    else if (matchesKey(data, "ctrl+o") && this.detailMode === "full") this.transcriptView.toggleExpanded();
    else if (matchesKey(data, "s") && canSteer(run)) this.startSteer(run);
    else if (matchesKey(data, "c") && canContinue(run)) this.startContinue(run);
    else if (matchesKey(data, "r") && canContinue(run)) this.handleReportKey(run, pendingReport);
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
