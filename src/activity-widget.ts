// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * One-line widget above the editor showing how many subagents run and wait right now, with the
 * panel shortcut. Shown only while something is running or queued.
 */

import { Text } from "@earendil-works/pi-tui";
import { listRuns, onRegistryChange } from "./run-registry.js";
import type { ThemeLike } from "./types.js";

/** The key that opens the subagents panel (shown in the widget). */
export const PANEL_SHORTCUT = "alt+a";

const WIDGET_KEY = "subagents";
/** setWidget content that removes the widget. */
const CLEAR_WIDGET: ((tui: unknown, theme: ThemeLike) => Text) | undefined = undefined;
/** Coalesce bursts of registry changes (a parallel call starting many runs) into one repaint. */
const REFRESH_DELAY_MS = 250;

/** The UI surface the widget draws on (the session context's `ui`). */
export interface WidgetUi {
  setWidget(
    key: string,
    content: ((tui: unknown, theme: ThemeLike) => Text) | undefined,
    options: { placement: "aboveEditor" | "belowEditor" },
  ): void;
}

/** The session's subagents: running, queued, and finished (completed, stopped, or failed; a chain
 *  step that never ran is not counted) — each subagent once, however often it was continued. */
export interface ActivityCounts {
  running: number;
  queued: number;
  finished: number;
  /** Any subagent in the session at all (the widget is shown while there is). */
  any: boolean;
}

export function activityCounts(): ActivityCounts {
  const counts: ActivityCounts = { running: 0, queued: 0, finished: 0, any: false };
  for (const run of listRuns()) {
    counts.any = true;
    if (run.status === "running") counts.running++;
    else if (run.status === "queued") counts.queued++;
    else if (run.status !== "skipped") counts.finished++;
  }
  return counts;
}

/** `subagents: ▶ 5 · ○ 1 · ✓ 3 · alt+a`, each count only when non-zero. Only the running count is
 *  highlighted, so an idle line (`subagents: ✓ 3 · alt+a`) is all dim. */
export function activityLine(counts: ActivityCounts, theme: ThemeLike): string {
  const parts: string[] = [];
  if (counts.running > 0) parts.push(theme.fg("accent", `▶ ${counts.running}`));
  if (counts.queued > 0) parts.push(theme.fg("dim", `○ ${counts.queued}`));
  if (counts.finished > 0) parts.push(theme.fg("dim", `✓ ${counts.finished}`));
  parts.push(theme.fg("dim", PANEL_SHORTCUT));
  return `${theme.fg("dim", "subagents:")} ${parts.join(theme.fg("dim", " · "))}`;
}

/** Keeps the widget in sync with the run registry for the bound UI. */
export class ActivityWidget {
  private ui: WidgetUi | null = null;
  private shownKey = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubscribe: () => void;

  constructor() {
    this.unsubscribe = onRegistryChange(() => this.schedule());
  }

  /** Draw on `ui` (the current session's), replacing any previous binding. */
  bind(ui: WidgetUi): void {
    this.ui = ui;
    this.shownKey = "";
    this.refresh();
  }

  /** Stop updating (the session is going away). The widget itself is cleared by pi. */
  dispose(): void {
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ui = null;
  }

  private schedule(): void {
    if (this.timer || !this.ui) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, REFRESH_DELAY_MS);
    this.timer.unref?.();
  }

  private refresh(): void {
    if (!this.ui) return;
    const counts = activityCounts();
    const key = `${counts.running}/${counts.queued}/${counts.finished}/${counts.any}`;
    if (key === this.shownKey) return;
    this.shownKey = key;
    if (!counts.any) {
      this.ui.setWidget(WIDGET_KEY, CLEAR_WIDGET, { placement: "aboveEditor" });
      return;
    }
    this.ui.setWidget(WIDGET_KEY, (_tui, theme) => new Text(activityLine(counts, theme), 0, 0), {
      placement: "aboveEditor",
    });
  }
}
