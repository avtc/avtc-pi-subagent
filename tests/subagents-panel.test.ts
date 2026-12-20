// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAllTestHooks } from "../src/extension.js";
import { renderReportMessage } from "../src/report-render.js";
import { restoreCalls } from "../src/run-records.js";
import { getRun } from "../src/run-registry.js";
import type { SubagentSettings } from "../src/schema.js";
import type { SubagentsPanel } from "../src/subagents-panel.js";
import {
  createDispatchHarness,
  type DispatchHarness,
  EXIT_CODE_SUCCESS,
  emitChildEvents,
  finishChild,
  injectEmptyModelConfig,
  mockTheme,
  setTestSettings,
  waitForProcs,
} from "./test-helpers.js";

const WITH_STDIN = true;
const NO_STDIN = false;
const NO_SIGNAL: AbortSignal | undefined = undefined;
const NO_UPDATES: Parameters<ToolDefinition["execute"]>[3] = undefined;
const WIDTH = 120;
const ESC = "\x1b";
const ENTER = "\r";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
};

type MockStdin = { write: ReturnType<typeof vi.fn> };
const stdinCommands = (proc: ChildProcess) =>
  (proc.stdin as unknown as MockStdin).write.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

// pi's message / tool components read the global theme (initialized by pi's interactive mode).
beforeAll(() => initTheme("dark", false));

describe("subagents panel", () => {
  let h: DispatchHarness;
  let panel: SubagentsPanel;
  const close = vi.fn();
  const tui = { requestRender: vi.fn(), terminal: { rows: 40, columns: WIDTH } } as unknown as TUI;

  const setup = async (settings: Partial<SubagentSettings>, withStdin: boolean, params: Record<string, unknown>) => {
    setTestSettings({ backgroundSubagents: true, spawnMode: "json", ...settings });
    h = createDispatchHarness([{ name: "worker" }, { name: "reviewer" }], withStdin);
    h.emitter.emit("session_start", { type: "session_start", reason: "startup" }, h.ctx);
    await (h.tools.get("subagent") as ToolDefinition).execute("id", params, NO_SIGNAL, NO_UPDATES, h.ctx);
    panel = await openPanel(tui);
  };

  /** Open the panel the way pi does: through the registered shortcut (real wiring and actions). */
  const openPanel = async (terminal: TUI): Promise<SubagentsPanel> => {
    let opened: SubagentsPanel | undefined;
    const custom = vi.fn((factory: (...args: unknown[]) => SubagentsPanel) => {
      opened = factory(terminal, mockTheme, {}, close);
      return Promise.resolve();
    });
    const shortcut = h.pi.registerShortcut.mock.calls[0][1] as { handler: (ctx: unknown) => Promise<void> };
    await shortcut.handler({ ...h.ctx, mode: "tui", ui: { custom } });
    return opened as SubagentsPanel;
  };

  const screen = () => panel.render(WIDTH).join("\n");
  /** The lines inside the frame (body, then footer), without the borders. */
  const content = () =>
    panel
      .render(WIDTH)
      .filter((line) => line.startsWith("│"))
      .map((line) => line.slice(2, -2).trimEnd());

  beforeEach(() => {
    _resetAllTestHooks();
    injectEmptyModelConfig();
    close.mockReset();
  });

  afterEach(() => {
    panel?.dispose();
    _resetAllTestHooks();
  });

  it("lists calls with their runs; the selected run is marked; finished runs collapse to one line", async () => {
    await setup({}, NO_STDIN, {
      tasks: [
        { agent: "worker", task: "build it" },
        { agent: "reviewer", task: "review it" },
      ],
    });
    await waitForProcs(h.procs, 2);
    finishChild(h.procs[1], "looks good", EXIT_CODE_SUCCESS);
    await settle();
    const lines = panel.render(WIDTH);
    expect(lines[0]).toMatch(/^╭─ Subagents ─+╮$/);
    expect(lines[lines.length - 1]).toMatch(/^╰─+╯$/);
    expect(lines.every((line) => visibleWidth(line) === WIDTH)).toBe(true); // framed, full lines
    const text = lines.join("\n");
    expect(text).toMatch(/parallel · 1\/2 .*· c1 · background/);
    expect(text).toMatch(/› ├ \S worker s1 · build it/); // running: spinner frame
    expect(text).toMatch(/└ ✓ reviewer s2 · review it/);
    expect(text).not.toContain("looks good"); // finished run: header line only
    expect(content().at(-1)).toBe("↑↓ select · enter open · x stop · esc close");
  });

  it("enter opens the detail view (expanded render + session line); esc goes back, esc again closes", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "build it" });
    await waitForProcs(h.procs, 1);
    emitChildEvents(h.procs[0], [
      { type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } },
    ]);
    panel.handleInput(ENTER);
    const text = content().join("\n");
    const flat = (s: string) => s.replace(/\s+/g, "");
    expect(flat(text)).toContain(flat(`session: ${getRun("s1")?.sessionFile}`)); // wrapped, not cut
    expect(text).toContain("→ read");
    expect(text).toContain("following · ↑↓ PgUp PgDn Home End scroll · t transcript · x stop · esc back");
    panel.handleInput(ESC);
    expect(screen()).toContain("enter open");
    panel.handleInput(ESC);
    expect(close).toHaveBeenCalled();
  });

  it("x asks for confirmation; a second x stops the selected run", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    panel.handleInput("x");
    expect(screen()).toContain("Press x again to stop worker s1");
    expect(h.procs[0].kill).not.toHaveBeenCalled();
    panel.handleInput("x");
    expect(h.procs[0].kill).toHaveBeenCalledWith("SIGTERM");
    h.procs[0].emit("close", 143);
    await settle();
    expect(getRun("s1")?.status).toBe("stopped");
    // A panel stop still reports to the agent as a follow-up.
    expect(h.pi.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("another key cancels a pending stop", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    panel.handleInput("x");
    panel.handleInput(DOWN);
    panel.handleInput("x");
    expect(h.procs[0].kill).not.toHaveBeenCalled();
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("detail view: s opens a steer input; enter sends it to the RPC child", async () => {
    await setup({ spawnMode: "rpc" }, WITH_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    panel.handleInput(ENTER);
    expect(screen()).toContain("s steer");
    panel.handleInput("s");
    expect(screen()).toContain("enter send · esc cancel");
    for (const ch of "go left") panel.handleInput(ch);
    panel.handleInput(ENTER);
    expect(stdinCommands(h.procs[0]).some((c) => c.streamingBehavior === "steer" && c.message === "go left")).toBe(
      true,
    );
    expect(screen()).toContain("Sent.");
    // The sent message is logged among the tool calls (not counted as a tool).
    expect(screen()).toContain("→ steer: go left");
    expect(getRun("s1")?.result?.progress.toolCount).toBe(0);
  });

  it("a multi-line follow-up to a running RPC subagent is logged on one line", async () => {
    await setup({ spawnMode: "rpc" }, WITH_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    expect(getRun("s1")?.handle?.followUp("also\nadd tests")).toBe(true);
    panel.handleInput(ENTER);
    expect(screen()).toContain("→ follow-up: also add tests");
  });

  it("c continues a finished run in a new call; its report joins the chat without starting a turn", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "first answer", EXIT_CODE_SUCCESS);
    await settle();
    h.pi.sendMessage.mockClear();
    const session = getRun("s1")?.sessionFile;
    panel.handleInput(ENTER);
    expect(screen()).toContain("t transcript · c continue · r report · esc back");
    panel.handleInput("c");
    expect(screen()).toContain("Continue s1: ");
    for (const ch of "go on") panel.handleInput(ch);
    panel.handleInput(ENTER);
    expect(screen()).toContain("Continued s1 in call c2.");
    await waitForProcs(h.procs, 2);
    const args = h.spawnMock.mock.calls[1][1] as string[];
    expect(args[args.indexOf("--session") + 1]).toBe(session);
    expect(args).toContain("go on");
    finishChild(h.procs[1], "second answer", EXIT_CODE_SUCCESS);
    await settle();
    expect(h.pi.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = h.pi.sendMessage.mock.calls[0];
    expect(message.content[0].text).toContain("second answer");
    expect(options).toEqual({ deliverAs: "followUp", triggerTurn: false });
  });

  it("r forwards a stopped run's last message to the agent (starts its turn)", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    emitChildEvents(h.procs[0], [
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "halfway there" }] } },
    ]);
    getRun("s1")?.handle?.stop();
    h.procs[0].emit("close", 1);
    await settle();
    expect(getRun("s1")?.status).toBe("stopped");
    h.pi.sendMessage.mockClear();
    panel.handleInput(ENTER);
    panel.handleInput("r"); // the call report carried no answer for a stopped run: sent right away
    expect(screen()).toContain("Report sent.");
    const [message, options] = h.pi.sendMessage.mock.calls[0];
    expect(message.content[0].text).toBe(
      [
        "The user forwarded the report of subagent s1 from the subagents panel.",
        "",
        "=== s1 worker · stopped · (pi default) ===",
        `session: ${getRun("s1")?.sessionFile}`,
        "halfway there",
      ].join("\n"),
    );
    expect(message.details).toMatchObject({ forwarded: true, runs: [{ id: "s1", finalAnswer: "halfway there" }] });
    expect(options).toEqual({ deliverAs: "followUp", triggerTurn: true });
  });

  it("r on a report that already reached the agent asks first; a second r sends it again", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "the answer", EXIT_CODE_SUCCESS);
    await settle();
    h.pi.sendMessage.mockClear();
    panel.handleInput(ENTER);
    panel.handleInput("r");
    expect(screen()).toContain("The report of s1 was already sent — press r again to send it again");
    expect(h.pi.sendMessage).not.toHaveBeenCalled();
    panel.handleInput("r");
    expect(screen()).toContain("Report sent.");
    expect(h.pi.sendMessage).toHaveBeenCalledTimes(1);
    panel.handleInput("r"); // sent again just now: asks again
    expect(screen()).toContain("press r again");
    panel.handleInput("\x1b[B"); // any other key cancels
    expect(screen()).not.toContain("press r again");
    expect(h.pi.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("a forwarded report renders with its own header", () => {
    const container = renderReportMessage(
      {
        callId: "c1",
        mode: "single",
        outcome: "stopped",
        forwarded: true,
        runs: [
          {
            id: "s1",
            agent: "worker",
            status: "stopped",
            model: "zai/glm-5",
            usage: undefined,
            elapsedMs: undefined,
            finalAnswer: "halfway",
            error: undefined,
          },
        ],
      },
      false,
      mockTheme,
    );
    const text = container.render(WIDTH).join("\n");
    expect(text).toContain("The user forwarded the report of subagent s1 from the subagents panel.");
    expect(text).toContain("worker s1 · stopped");
  });

  it("the full view of a restored run whose session file cannot be read says why", async () => {
    setTestSettings(null);
    h = createDispatchHarness([{ name: "worker" }], NO_STDIN);
    restoreCalls([
      {
        id: "c1",
        mode: "single",
        background: true,
        runs: [
          {
            id: "s1",
            agent: "worker",
            task: "t",
            cwd: undefined,
            sessionFile: join(tmpdir(), "pi-subagent-missing-session.jsonl"),
            isFork: false,
            status: "completed",
            started: true,
            model: undefined,
            usage: undefined,
            startTime: 1,
            endTime: 2,
            lastMessage: "done",
            deliveredAnswer: "done",
          },
        ],
      },
    ]);
    panel = await openPanel(tui);
    expect(screen()).toMatch(/✓ worker s1 · t/);
    panel.handleInput(ENTER);
    expect(screen()).toContain("c continue · r report");
    panel.handleInput("t");
    expect(screen()).toContain("Transcript unavailable: ");
  });

  it("a call header is selectable; x twice on it stops every run still going (one report follows)", async () => {
    await setup({}, NO_STDIN, {
      tasks: [
        { agent: "worker", task: "a" },
        { agent: "worker", task: "b" },
        { agent: "reviewer", task: "c" },
      ],
    });
    await waitForProcs(h.procs, 3);
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
    h.pi.sendMessage.mockClear();
    panel.handleInput(UP); // from the first run up to its call header
    expect(screen()).toMatch(/› \S parallel · 1\/3/);
    panel.handleInput(ENTER); // a header opens nothing
    expect(screen()).toContain("enter open");
    panel.handleInput("x");
    expect(screen()).toContain("Press x again to stop call c1 (2 subagents)");
    panel.handleInput(DOWN); // any other key cancels
    expect(screen()).not.toContain("Press x again");
    panel.handleInput(UP);
    panel.handleInput("x");
    panel.handleInput("x");
    expect(getRun("s2")?.stopRequested).toBe(true);
    expect(getRun("s3")?.stopRequested).toBe(true);
    expect(getRun("s1")?.status).toBe("completed");
    h.procs[1].emit("close", 1);
    h.procs[2].emit("close", 1);
    await settle();
    expect(getRun("s2")?.status).toBe("stopped");
    expect(getRun("s3")?.status).toBe("stopped");
    expect(h.pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.pi.sendMessage.mock.calls[0][0].content[0].text).toContain("Subagent call c1 finished: 1/3 completed.");
  });

  it("a finished call's header offers no stop", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
    panel.handleInput(UP);
    panel.handleInput("x");
    expect(screen()).not.toContain("Press x again");
  });

  it("a continued subagent is listed once, and its progress carries over the continuation", async () => {
    const assistant = (text: string) => ({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        usage: { input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
      },
    });
    await setup({}, NO_STDIN, { agent: "worker", task: "first task" });
    await waitForProcs(h.procs, 1);
    emitChildEvents(h.procs[0], [
      { type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } },
      assistant("first answer"),
    ]);
    h.procs[0].emit("close", EXIT_CODE_SUCCESS);
    await settle();
    expect(getRun("s1")?.result?.usage.turns).toBe(1);

    panel.handleInput(ENTER);
    panel.handleInput("c");
    for (const ch of "also add tests") panel.handleInput(ch);
    panel.handleInput(ENTER);
    await waitForProcs(h.procs, 2);
    panel.handleInput(ESC); // back to the list

    const list = screen();
    expect(list.match(/worker s1/g)).toHaveLength(1); // once, under the call that continued it
    expect(list).toContain("c2 · background");
    expect(list).not.toContain("c1 · background"); // nothing else left in the first call

    emitChildEvents(h.procs[1], [assistant("second answer")]);
    h.procs[1].emit("close", EXIT_CODE_SUCCESS);
    await settle();
    const run = getRun("s1");
    expect(run?.result?.usage.turns).toBe(2); // the session's totals
    expect(run?.result?.progress.toolCount).toBe(1);
    panel.handleInput(ENTER);
    const detail = screen();
    expect(detail).toContain("→ read: a.ts"); // the first segment's tools stay
    expect(detail.indexOf("→ read: a.ts")).toBeLessThan(detail.indexOf("→ follow-up: also add tests"));
    expect(detail).toContain("second answer");
  });

  it("a running run cannot be continued from the panel", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    panel.handleInput(ENTER);
    expect(screen()).not.toContain("c continue");
    panel.handleInput("c");
    expect(screen()).not.toContain("Continue s1: ");
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("a queued run can be steered: the message waits for its start", async () => {
    await setup({ subagentConcurrency: 1 }, NO_STDIN, {
      tasks: [
        { agent: "worker", task: "a" },
        { agent: "reviewer", task: "b" },
      ],
    });
    await waitForProcs(h.procs, 1);
    panel.handleInput(DOWN); // the call header → s1
    panel.handleInput(DOWN); // → s2 (queued)
    panel.handleInput(ENTER);
    expect(screen()).toContain("s steer");
    panel.handleInput("s");
    for (const ch of "go left") panel.handleInput(ch);
    panel.handleInput(ENTER);
    expect(screen()).toContain("Queued.");
    expect(getRun("s2")?.queuedMessages).toEqual(["go left"]);
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await waitForProcs(h.procs, 2);
    finishChild(h.procs[1], "done", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("JSON runs offer no steering", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    panel.handleInput(ENTER);
    expect(screen()).not.toContain("s steer");
    panel.handleInput("s");
    expect(screen()).not.toContain("enter send");
  });

  it("t switches the detail view to the full transcript drawn with pi's components, and back", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "build it" });
    await waitForProcs(h.procs, 1);
    emitChildEvents(h.procs[0], [
      { type: "message_end", message: { role: "user", content: [{ type: "text", text: "Task: build it" }] } },
      {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "I will read the file first." }] },
      },
      { type: "tool_execution_start", toolCallId: "t1", toolName: "custom_tool", args: { path: "a.ts" } },
      {
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "custom_tool",
        result: { content: [{ type: "text", text: "FILE CONTENTS" }] },
        isError: false,
      },
      { type: "compaction_start", reason: "threshold" },
      { type: "compaction_end", reason: "threshold" },
    ]);
    panel.handleInput(ENTER);
    expect(screen()).toContain("t transcript");
    expect(screen()).not.toContain("Task: build it"); // the progress view shows no user messages

    panel.handleInput("t");
    const full = screen();
    expect(full).toContain("Task: build it");
    expect(full).toContain("I will read the file first.");
    expect(full).toContain("custom_tool");
    expect(full).toContain("── context compacted ──");
    expect(full).toContain("ctrl+o expand · t progress");

    panel.handleInput("t");
    expect(screen()).toContain("t transcript");
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("the full view notes how many items were dropped from the bounded transcript", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    const events = Array.from({ length: 503 }, (_, i) => ({
      type: "message_end",
      message: { role: "user", content: `m${i}` },
    }));
    emitChildEvents(h.procs[0], events);
    panel.handleInput(ENTER);
    panel.handleInput("t");
    panel.handleInput("\x1b[H"); // home is not bound; scrolling up reveals the top
    for (let i = 0; i < 5000; i++) panel.handleInput("\x1b[A");
    expect(screen()).toContain("… 3 earlier items");
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("the shortcut opens an overlay whose full view uses pi's built-in tool renderers", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    await waitForProcs(h.procs, 1);
    emitChildEvents(h.procs[0], [
      { type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "src/app.ts" } },
    ]);
    let opened: SubagentsPanel | undefined;
    const custom = vi.fn((factory: (...args: unknown[]) => SubagentsPanel, options: unknown) => {
      opened = factory(tui, mockTheme, {}, vi.fn());
      expect(options).toMatchObject({ overlay: true });
      return Promise.resolve();
    });
    const shortcut = h.pi.registerShortcut.mock.calls[0][1] as { handler: (ctx: unknown) => Promise<void> };
    await shortcut.handler({ mode: "tui", cwd: process.cwd(), ui: { custom } });
    expect(opened).toBeDefined();
    const overlay = opened as SubagentsPanel;
    overlay.handleInput(ENTER);
    overlay.handleInput("t");
    expect(overlay.render(WIDTH).join("\n")).toContain("src/app.ts");
    overlay.dispose();
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("active calls come first in start order, finished calls after them (latest first); the selection follows its run", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "first" });
    await waitForProcs(h.procs, 1);
    expect(screen()).toMatch(/› └ \S worker s1 · first/);
    const dispatch = (id: string, agent: string, task: string) =>
      (h.tools.get("subagent") as ToolDefinition).execute(id, { agent, task }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await dispatch("id2", "reviewer", "second");
    await dispatch("id3", "worker", "third");
    await waitForProcs(h.procs, 3);
    let text = screen();
    expect(text.indexOf("worker s1")).toBeLessThan(text.indexOf("reviewer s2")); // active: start order
    expect(text.indexOf("reviewer s2")).toBeLessThan(text.indexOf("worker s3"));
    finishChild(h.procs[0], "a", EXIT_CODE_SUCCESS);
    finishChild(h.procs[1], "b", EXIT_CODE_SUCCESS);
    await settle();
    text = screen();
    // The third call is still active; of the two finished calls, the later-started one is listed first.
    expect(text.indexOf("worker s3")).toBeLessThan(text.indexOf("reviewer s2"));
    expect(text.indexOf("reviewer s2")).toBeLessThan(text.indexOf("worker s1"));
    expect(text).toMatch(/› └ ✓ worker s1 · first/); // the selection moved with its run
    finishChild(h.procs[2], "c", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("PgUp / PgDn move the list selection about a page", async () => {
    await setup({ subagentConcurrency: null }, NO_STDIN, {
      tasks: Array.from({ length: 12 }, (_, i) => ({ agent: "worker", task: `t${i}` })),
    });
    await waitForProcs(h.procs, 12);
    for (const proc of h.procs) finishChild(proc, "done", EXIT_CODE_SUCCESS);
    await settle();
    const short = { requestRender: vi.fn(), terminal: { rows: 12, columns: WIDTH } } as unknown as TUI;
    panel.dispose();
    panel = await openPanel(short);
    const selected = () => panel.render(WIDTH).find((line) => line.includes("› "));
    expect(selected()).toContain("worker s1 ");
    panel.handleInput(PAGE_DOWN);
    expect(selected()).not.toContain("worker s1 ");
    expect(selected()).toContain("worker s");
    panel.handleInput(PAGE_UP);
    expect(selected()).toContain("worker s1 ");
  });

  it("a collapsed row fits the panel width instead of wrapping", async () => {
    await setup({}, NO_STDIN, {
      agent: "worker",
      task: "Review the following changed files for all quality aspects ".repeat(4),
    });
    await waitForProcs(h.procs, 1);
    emitChildEvents(h.procs[0], [
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "working" }],
          usage: { input: 133_000, output: 30_000, cacheRead: 4_600_000, cacheWrite: 0, cost: { total: 1.5248 } },
        },
      },
    ]);
    const rows = content();
    const header = rows.findIndex((line) => line.includes("worker s1"));
    expect(rows[header]).toContain("$1.5248"); // the stats stay on the row; the task is shortened
    expect(rows[header]).toContain("…");
    expect(rows[header + 1]).not.toMatch(/^\s+\S+ · \d\d:\d\d:\d\d$/); // no wrapped tail
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("the detail view pins the run's usage (incl. cost) above the hints, while it runs", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "build it" });
    await waitForProcs(h.procs, 1);
    emitChildEvents(h.procs[0], [
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "working" }],
          usage: { input: 12_000, output: 2_000, cacheRead: 96_000, cacheWrite: 0, cost: { total: 0.0123 } },
        },
      },
    ]);
    panel.handleInput(ENTER);
    const rows = content();
    expect(rows.at(-2)).toMatch(/↑12k ↓2\.0k · R96k · \$0\.0123 · .*00:00:0\d$/);
    expect(rows.at(-2)).toMatch(/^\S worker s1 · 1⟳ · ↑12k/); // status icon, agent, id (no model in this harness)
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("home scrolls the detail view to the top, end follows again; the wheel scrolls too", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "build it" });
    await waitForProcs(h.procs, 1);
    emitChildEvents(
      h.procs[0],
      Array.from({ length: 80 }, (_, i) => ({
        type: "tool_execution_start",
        toolCallId: `t${i}`,
        toolName: "read",
        args: { path: `file-${i}.ts` },
      })),
    );
    panel.handleInput(ENTER);
    expect(screen()).toContain("file-79.ts"); // following: the tail
    panel.handleInput("\x1b[H"); // home
    expect(screen()).toContain("paused — end to follow");
    expect(screen()).toContain("session:");
    expect(screen()).not.toContain("file-79.ts");
    const wheel = (wheelDelta: number) =>
      panel.handleMouse({ type: "wheel", button: "none", wheelDelta } as unknown as TuiMouseEvent);
    expect(wheel(3)).toEqual({ handled: true });
    expect(screen()).not.toContain("session:"); // scrolled down three lines
    panel.handleInput("\x1b[F"); // end
    expect(screen()).toContain("file-79.ts");
    expect(screen()).toContain("following ·");
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("a queued run's row ends with queued", async () => {
    await setup({ subagentConcurrency: 1 }, NO_STDIN, {
      tasks: [
        { agent: "worker", task: "a" },
        { agent: "reviewer", task: "b" },
      ],
    });
    await waitForProcs(h.procs, 1);
    expect(screen()).toMatch(/○ reviewer s2 · b · queued/);
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await waitForProcs(h.procs, 2);
    finishChild(h.procs[1], "done", EXIT_CODE_SUCCESS);
    await settle();
  });

  it("an empty session says so", async () => {
    setTestSettings(null);
    h = createDispatchHarness([{ name: "worker" }], NO_STDIN);
    panel = await openPanel(tui);
    expect(screen()).toContain("No subagents in this session.");
  });

  it("registers alt+a and /subagents in the root session; outside the TUI it explains why", async () => {
    await setup({}, NO_STDIN, { agent: "worker", task: "a" });
    expect(h.pi.registerShortcut).toHaveBeenCalledWith(
      "alt+a",
      expect.objectContaining({ description: "Open the subagents panel" }),
    );
    const notify = vi.fn();
    const shortcut = h.pi.registerShortcut.mock.calls[0][1] as { handler: (ctx: unknown) => Promise<void> };
    await shortcut.handler({ mode: "rpc", ui: { notify } });
    expect(notify).toHaveBeenCalledWith("The subagents panel needs the interactive terminal UI.", "warning");
    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await settle();
  });
});
