// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * A subagent's conversation as it streams, kept for the panel's full view: user messages (the
 * task, steering and follow-up messages), complete assistant messages, tool executions with their
 * arguments and results, and compaction markers.
 *
 * Built from the same child event stream the progress view uses (no session-file reading).
 * Memory is bounded: the newest items are kept (older ones are counted as dropped) and each tool
 * result's text is capped.
 */

/** Max items kept per run; older items are dropped and counted. */
const MAX_TRANSCRIPT_ITEMS = 500;
/** Max characters kept per tool-result text part (head and tail, marker in between). */
const MAX_RESULT_TEXT = 50_000;

/** A complete assistant message as streamed by the child (rendered with pi's own component). */
export interface TranscriptAssistantMessage {
  role: "assistant";
  content: unknown[];
  [key: string]: unknown;
}

/** A tool result (or the latest partial result while the tool runs). */
export interface TranscriptToolResult {
  content: unknown[];
  details: unknown;
}

export type TranscriptItem =
  | { kind: "user"; text: string }
  | { kind: "assistant"; message: TranscriptAssistantMessage }
  | {
      kind: "tool";
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
      result: TranscriptToolResult | undefined;
      isError: boolean;
      done: boolean;
    }
  | { kind: "compaction"; done: boolean; aborted: boolean };

export interface Transcript {
  items: TranscriptItem[];
  /** Items evicted from the front to keep the buffer bounded. */
  dropped: number;
}

/** The subset of a child stream event the transcript reads (untrusted JSON). */
export interface TranscriptEvent {
  type?: string;
  message?: { role?: string; content?: unknown };
  toolName?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  partialResult?: unknown;
  isError?: boolean;
  aborted?: boolean;
}

export function createTranscript(): Transcript {
  return { items: [], dropped: 0 };
}

function push(transcript: Transcript, item: TranscriptItem): void {
  transcript.items.push(item);
  if (transcript.items.length > MAX_TRANSCRIPT_ITEMS) {
    transcript.items.shift();
    transcript.dropped += 1;
  }
}

/** Plain text of a user message's content (a string or an array of content parts). */
function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text ?? "") : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

function capText(text: string): string {
  if (text.length <= MAX_RESULT_TEXT) return text;
  const half = Math.floor(MAX_RESULT_TEXT / 2);
  return `${text.slice(0, half)}\n…\n${text.slice(-half)}`;
}

/** Normalize a tool result payload, capping its text parts. */
function toolResult(raw: unknown): TranscriptToolResult | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { content, details } = raw as { content?: unknown; details?: unknown };
  const parts = Array.isArray(content) ? content : [];
  return {
    content: parts.map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? { ...(part as object), text: capText(String((part as { text?: unknown }).text ?? "")) }
        : part,
    ),
    details,
  };
}

function findTool(transcript: Transcript, toolCallId: string): Extract<TranscriptItem, { kind: "tool" }> | undefined {
  for (let i = transcript.items.length - 1; i >= 0; i--) {
    const item = transcript.items[i];
    if (item.kind === "tool" && item.toolCallId === toolCallId) return item;
  }
  return undefined;
}

/** Fold one child stream event into the transcript (events of other types are ignored). */
export function appendTranscriptEvent(transcript: Transcript, event: TranscriptEvent): void {
  switch (event.type) {
    case "message_end": {
      const role = event.message?.role;
      if (role === "user") {
        const text = userText(event.message?.content);
        if (text) push(transcript, { kind: "user", text });
      } else if (role === "assistant" && Array.isArray(event.message?.content)) {
        push(transcript, { kind: "assistant", message: event.message as TranscriptAssistantMessage });
      }
      return;
    }
    case "tool_execution_start":
      push(transcript, {
        kind: "tool",
        toolCallId: event.toolCallId ?? "",
        toolName: event.toolName ?? "unknown",
        args: event.args ?? {},
        result: undefined,
        isError: false,
        done: false,
      });
      return;
    case "tool_execution_update": {
      const tool = findTool(transcript, event.toolCallId ?? "");
      if (tool) tool.result = toolResult(event.partialResult);
      return;
    }
    case "tool_execution_end": {
      const tool = findTool(transcript, event.toolCallId ?? "");
      if (tool) {
        tool.result = toolResult(event.result);
        tool.isError = event.isError === true;
        tool.done = true;
      }
      return;
    }
    case "compaction_start":
      push(transcript, { kind: "compaction", done: false, aborted: false });
      return;
    case "compaction_end": {
      for (let i = transcript.items.length - 1; i >= 0; i--) {
        const item = transcript.items[i];
        if (item.kind === "compaction" && !item.done) {
          item.done = true;
          item.aborted = event.aborted === true;
          break;
        }
      }
      return;
    }
    default:
      return;
  }
}
