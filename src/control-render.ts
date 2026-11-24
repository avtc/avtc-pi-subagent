// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// How `subagent_control` calls and results are drawn in the session. A call is one line — the
// tool's name, then the action, its target, and the message or query. Collapsed, it keeps the
// first line of a message and cuts what is long; expanded, it shows the whole message below.
// A result is shown in full up to twelve lines; a longer one collapses behind an expand hint,
// except an error, which is always shown whole.

import { Container, Text } from "@earendil-works/pi-tui";
import type { ControlDetails } from "./control-tool.js";
import { renderBackgroundStart } from "./report-render.js";
import { getCall } from "./run-registry.js";
import type { ThemeLike } from "./types.js";

const TOOL_NAME = "subagent_control";
/** Lines of a result shown before it collapses. */
const COLLAPSED_LINE_LIMIT = 12;
/** Characters of a message line or a query kept on the collapsed call line. */
const CALL_PREVIEW_MAX_CHARS = 80;
const EXPAND_HINT = "(Ctrl+O to expand)";
const CONTINUATION_INDENT = "  ";
const NO_PADDING = 0;
const ELLIPSIS = "…";
const ACTIONS = ["list", "steer", "stop", "continue"] as const;

/** The arguments as they stream in: a field may be missing or cut off until the call is complete. */
export interface ControlCallArgs {
  action?: string;
  id?: string;
  message?: string;
  query?: string;
}

/** What the result renderer reads from a tool result. */
export interface ControlResultView {
  content: unknown;
  details?: unknown;
  isError?: boolean;
}

/** `text` cut to the collapsed preview length. */
function preview(text: string): string {
  return text.length > CALL_PREVIEW_MAX_CHARS ? `${text.slice(0, CALL_PREVIEW_MAX_CHARS)}${ELLIPSIS}` : text;
}

/** The message without the blank lines around it: its first line trimmed, the others as written. */
function messageLines(message: string): string[] {
  const lines = message.replace(/\r\n?/g, "\n").split("\n");
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0) return [];
  const last = lines.findLastIndex((line) => line.trim() !== "");
  return lines.slice(first, last + 1).map((line, i) => (i === 0 ? line.trim() : line));
}

/** The text after the tool's name: the action and what it acts on, one line or more when expanded. */
function callLines(args: ControlCallArgs, action: (typeof ACTIONS)[number], expanded: boolean): string[] {
  const id = args.id ?? "";
  if (action === "list") {
    const query = args.query ?? "";
    return [query ? `list /${expanded ? query : preview(query)}/` : "list"];
  }
  if (action === "stop") return [id ? `stop ${getCall(id) ? `call ${id}` : id}` : "stop"];
  const target = id ? `${action} ${id}` : action;
  const [head, ...rest] = messageLines(args.message ?? "");
  if (head === undefined) return [target];
  if (expanded) return [`${target}: ${head}`, ...rest.map((line) => `${CONTINUATION_INDENT}${line}`)];
  // a cut head already ends with the ellipsis; otherwise the ellipsis marks the lines left out
  const marksHiddenLines = rest.length > 0 && head.length <= CALL_PREVIEW_MAX_CHARS;
  return [`${target}: ${preview(head)}${marksHiddenLines ? ELLIPSIS : ""}`];
}

/** Draw a call: the name in the tool title style, the rest dim on the same line; the lines of an
 *  expanded message follow below. */
export function renderControlCall(args: ControlCallArgs, theme: ThemeLike, expanded: boolean): Text {
  const name = theme.fg("toolTitle", theme.bold(TOOL_NAME));
  const action = ACTIONS.find((candidate) => candidate === args.action);
  const [qualifier, ...below] =
    action === undefined ? [] : callLines(args, action, expanded).map((line) => theme.fg("dim", line));
  if (qualifier === undefined) return new Text(name, NO_PADDING, NO_PADDING);
  const text = [`${name} ${qualifier}`, ...below].join("\n");
  return new Text(text, NO_PADDING, NO_PADDING);
}

/** The first text block of a result. */
function resultText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  for (const part of content) {
    const block = part as { type?: unknown; text?: unknown } | null;
    if (block?.type === "text" && typeof block.text === "string") return block.text;
  }
  return "";
}

/** Draw a result: whole when expanded or an error, else at most the collapsed number of lines. */
export function renderControlResult(result: ControlResultView, expanded: boolean, theme: ThemeLike): Container | Text {
  const details = result.details as ControlDetails | undefined;
  if (details?.background) return renderBackgroundStart(details.background, theme);
  const text = resultText(result.content);
  const lines = text.split("\n");
  if (expanded || result.isError === true || lines.length <= COLLAPSED_LINE_LIMIT) {
    return new Text(text, NO_PADDING, NO_PADDING);
  }
  const container = new Container();
  container.addChild(new Text(lines.slice(0, COLLAPSED_LINE_LIMIT).join("\n"), NO_PADDING, NO_PADDING));
  container.addChild(new Text(theme.fg("muted", EXPAND_HINT), NO_PADDING, NO_PADDING));
  return container;
}
