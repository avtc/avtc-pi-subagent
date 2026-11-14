// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * The panel's full view of a run: its transcript drawn with pi's own message and tool components,
 * so it reads like the main session — user and assistant messages (text and thinking), tool calls
 * with their renderers (pi's built-in tools, this extension's `subagent` tool with its nested
 * progress, a generic rendering for other tools), compaction markers, and the text still
 * streaming in.
 */

import {
  AssistantMessageComponent,
  getMarkdownTheme,
  type ToolDefinition,
  ToolExecutionComponent,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { SubagentRun } from "./run-registry.js";
import type { TranscriptItem } from "./transcript.js";
import type { ThemeLike } from "./types.js";

/** Tool renderers by tool name (`undefined` → pi's generic rendering). */
export type ToolRendererLookup = (toolName: string) => ToolDefinition | undefined;

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;
type DrawableItem = Exclude<TranscriptItem, { kind: "compaction" }>;

/** Thinking blocks stay visible (the full view is for inspecting what the subagent did). */
const HIDE_THINKING = false;
const NO_TOOL_OPTIONS = undefined;

/** Draws transcripts, reusing one component per transcript item across refreshes. */
export class TranscriptView {
  private expanded = false;
  private readonly components = new WeakMap<DrawableItem, Component>();
  /** The result object each tool component last received (re-sent only when it changes). */
  private readonly shownResults = new WeakMap<ToolItem, { result: unknown; done: boolean }>();

  constructor(
    private readonly tui: TUI,
    private readonly renderers: ToolRendererLookup,
    private readonly cwd: string,
  ) {}

  /** Toggle tool-output expansion (as ctrl+o does in the main session). */
  toggleExpanded(): void {
    this.expanded = !this.expanded;
  }

  private component(item: DrawableItem): Component {
    const cached = this.components.get(item);
    if (cached) return cached;
    let created: Component;
    if (item.kind === "user") created = new UserMessageComponent(item.text, getMarkdownTheme());
    else if (item.kind === "assistant") {
      created = new AssistantMessageComponent(
        item.message as unknown as ConstructorParameters<typeof AssistantMessageComponent>[0],
        HIDE_THINKING,
        getMarkdownTheme(),
      );
    } else {
      const tool = new ToolExecutionComponent(
        item.toolName,
        item.toolCallId,
        item.args,
        NO_TOOL_OPTIONS,
        this.renderers(item.toolName),
        this.tui,
        this.cwd,
      );
      tool.setArgsComplete();
      tool.markExecutionStarted();
      created = tool;
    }
    this.components.set(item, created);
    return created;
  }

  private syncTool(item: ToolItem, component: ToolExecutionComponent): void {
    component.setExpanded(this.expanded);
    const shown = this.shownResults.get(item);
    if (!item.result || (shown && shown.result === item.result && shown.done === item.done)) return;
    component.updateResult(
      {
        content: item.result.content as Array<{ type: string; text?: string }>,
        details: item.result.details,
        isError: item.isError,
      },
      !item.done,
    );
    this.shownResults.set(item, { result: item.result, done: item.done });
  }

  /** Lines of `run`'s transcript at `width`. */
  render(run: SubagentRun, width: number, theme: ThemeLike): string[] {
    const lines: string[] = [];
    if (run.transcript.dropped > 0) lines.push(theme.fg("dim", `… ${run.transcript.dropped} earlier items`));
    for (const item of run.transcript.items) {
      if (item.kind === "compaction") {
        lines.push(theme.fg("dim", "── context compacted ──"));
        continue;
      }
      const component = this.component(item);
      if (item.kind === "tool") this.syncTool(item, component as ToolExecutionComponent);
      lines.push(...component.render(width));
    }
    // Text of the message still streaming (complete messages arrive as transcript items).
    const result = run.result;
    if (run.status === "running" && result) {
      const streamed = result.output ?? "";
      const done = result.finalAnswer ?? "";
      const tail = done && streamed.startsWith(done) ? streamed.slice(done.length) : done ? "" : streamed;
      if (tail.trim()) {
        const partial = new AssistantMessageComponent(
          {
            role: "assistant",
            content: [{ type: "text", text: tail.trimStart() }],
          } as unknown as ConstructorParameters<typeof AssistantMessageComponent>[0],
          HIDE_THINKING,
          getMarkdownTheme(),
        );
        lines.push(...partial.render(width));
      }
    }
    return lines;
  }
}
