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

/** Running / queued counts across the session's runs. */
export function activityCounts(): { running: number; queued: number } {
  let running = 0;
  let queued = 0;
  for (const run of listRuns()) {
    if (run.status === "running") running++;
    else if (run.status === "queued") queued++;
  }
  return { running, queued };
}

/** `subagents: ▶ 5 · ○ 1 · alt+a` (the queued part only when something waits). */
export function activityLine(counts: { running: number; queued: number }, theme: ThemeLike): string {
  const parts = [theme.fg("accent", `▶ ${counts.running}`)];
  if (counts.queued > 0) parts.push(theme.fg("dim", `○ ${counts.queued}`));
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
    const key = `${counts.running}/${counts.queued}`;
    if (key === this.shownKey) return;
    this.shownKey = key;
    if (counts.running === 0 && counts.queued === 0) {
      this.ui.setWidget(WIDGET_KEY, CLEAR_WIDGET, { placement: "aboveEditor" });
      return;
    }
    this.ui.setWidget(WIDGET_KEY, (_tui, theme) => new Text(activityLine(counts, theme), 0, 0), {
      placement: "aboveEditor",
    });
  }
}
