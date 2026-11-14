// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import { describe, expect, it } from "vitest";
import { appendTranscriptEvent, createTranscript } from "../src/transcript.js";

describe("transcript", () => {
  it("keeps user text from string or part-array content", () => {
    const t = createTranscript();
    appendTranscriptEvent(t, { type: "message_end", message: { role: "user", content: "plain" } });
    appendTranscriptEvent(t, {
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] },
    });
    expect(t.items).toEqual([
      { kind: "user", text: "plain" },
      { kind: "user", text: "a\nb" },
    ]);
  });

  it("tracks a tool from start through partial updates to its final result", () => {
    const t = createTranscript();
    appendTranscriptEvent(t, { type: "tool_execution_start", toolCallId: "x", toolName: "subagent", args: { a: 1 } });
    appendTranscriptEvent(t, {
      type: "tool_execution_update",
      toolCallId: "x",
      partialResult: { content: [{ type: "text", text: "half" }], details: { n: 1 } },
    });
    expect(t.items[0]).toMatchObject({ done: false, result: { details: { n: 1 } } });
    appendTranscriptEvent(t, {
      type: "tool_execution_end",
      toolCallId: "x",
      result: { content: [{ type: "text", text: "all" }], details: { n: 2 } },
      isError: true,
    });
    expect(t.items[0]).toMatchObject({
      kind: "tool",
      toolName: "subagent",
      args: { a: 1 },
      done: true,
      isError: true,
      result: { content: [{ type: "text", text: "all" }], details: { n: 2 } },
    });
  });

  it("caps long tool-result text keeping head and tail", () => {
    const t = createTranscript();
    const long = `${"h".repeat(40_000)}${"t".repeat(40_000)}`;
    appendTranscriptEvent(t, { type: "tool_execution_start", toolCallId: "x", toolName: "read" });
    appendTranscriptEvent(t, {
      type: "tool_execution_end",
      toolCallId: "x",
      result: { content: [{ type: "text", text: long }] },
    });
    const item = t.items[0];
    if (item.kind !== "tool" || !item.result) throw new Error("expected a finished tool item");
    const text = (item.result.content[0] as { text: string }).text;
    expect(text.length).toBeLessThan(long.length);
    expect(text.startsWith("hhh")).toBe(true);
    expect(text.endsWith("ttt")).toBe(true);
  });

  it("marks compactions done / aborted", () => {
    const t = createTranscript();
    appendTranscriptEvent(t, { type: "compaction_start" });
    appendTranscriptEvent(t, { type: "compaction_end", aborted: true });
    expect(t.items).toEqual([{ kind: "compaction", done: true, aborted: true }]);
  });

  it("keeps the newest items and counts the dropped ones", () => {
    const t = createTranscript();
    for (let i = 0; i < 505; i++) {
      appendTranscriptEvent(t, { type: "message_end", message: { role: "user", content: `m${i}` } });
    }
    expect(t.items).toHaveLength(500);
    expect(t.dropped).toBe(5);
    expect(t.items[0]).toEqual({ kind: "user", text: "m5" });
  });

  it("ignores events it does not model", () => {
    const t = createTranscript();
    appendTranscriptEvent(t, { type: "agent_start" });
    appendTranscriptEvent(t, { type: "tool_execution_end", toolCallId: "unknown" });
    expect(t.items).toEqual([]);
  });
});
