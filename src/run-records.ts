// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * Subagent calls as recorded in the session, so they can be listed again after the session is
 * resumed. Every tool result and report that carries a call's state also carries a compact record
 * of it (ids, agents, tasks, session files, statuses, usage, last messages). When a session starts
 * (not on /reload, which keeps the live registry) the latest record of each call is read back
 * from the session branch and the registry is rebuilt: finished runs stay inspectable and
 * continuable; runs that were still going when the session ended come back as stopped. A
 * restored run's transcript is read from its own session file when the panel first shows it.
 */

import { existsSync, readFileSync } from "node:fs";
import { createPlaceholderResult } from "./progress-tracking.js";
import { lastMessage } from "./report.js";
import { type RunStatus, restoreRegistry, runsOf, type SubagentCall, type SubagentRun } from "./run-registry.js";
import { appendTranscriptEvent, createTranscript, type TranscriptEvent } from "./transcript.js";
import type { ExecutionMode, UsageStats } from "./types.js";

/** One run of a recorded call. */
export interface RunRecord {
  id: string;
  agent: string;
  task: string;
  cwd: string | undefined;
  sessionFile: string;
  isFork: boolean;
  status: RunStatus;
  started: boolean;
  model: string | undefined;
  usage: UsageStats | undefined;
  startTime: number | undefined;
  endTime: number | undefined;
  lastMessage: string;
  deliveredAnswer: string | undefined;
}

/** A call as recorded in the session. */
export interface CallRecord {
  id: string;
  mode: ExecutionMode;
  background: boolean;
  runs: RunRecord[];
}

function runRecord(run: SubagentRun): RunRecord {
  const r = run.result;
  return {
    id: run.id,
    agent: run.agent,
    task: run.task,
    cwd: run.cwd,
    sessionFile: run.sessionFile,
    isFork: run.isFork,
    status: run.status,
    started: run.started,
    model: r?.model ?? run.model,
    usage: r?.usage,
    startTime: r?.startTime,
    endTime: r?.endTime,
    lastMessage: lastMessage(run),
    deliveredAnswer: run.deliveredAnswer,
  };
}

/** The record of `call` as it stands now (a run a later call continued: as it ended in this call). */
export function callRecord(call: SubagentCall): CallRecord {
  return { id: call.id, mode: call.mode, background: call.background, runs: runsOf(call).map(runRecord) };
}

// ── reading back ─────────────────────────────────────────────────────────────

const isString = (v: unknown): v is string => typeof v === "string";

function isRunRecord(v: unknown): v is RunRecord {
  const r = v as Partial<RunRecord> | null;
  return !!r && isString(r.id) && isString(r.agent) && isString(r.sessionFile) && isString(r.status);
}

function isCallRecord(v: unknown): v is CallRecord {
  const c = v as Partial<CallRecord> | null;
  return !!c && isString(c.id) && isString(c.mode) && Array.isArray(c.runs) && c.runs.every(isRunRecord);
}

/** The parts of a session entry that may carry a call record (untrusted JSON). */
interface EntryLike {
  type?: string;
  customType?: string;
  details?: unknown;
  message?: { role?: string; toolName?: string; details?: unknown };
}

/** The latest record of every call found in `entries` (session order), ordered by first appearance.
 *  Records come from results of `toolNames` and from messages of `reportType`. */
export function readCallRecords(
  entries: readonly unknown[],
  reportType: string,
  toolNames: readonly string[],
): CallRecord[] {
  const byId = new Map<string, CallRecord>();
  for (const raw of entries) {
    const entry = raw as EntryLike;
    let details: unknown;
    if (entry.type === "message" && entry.message?.role === "toolResult") {
      if (toolNames.includes(entry.message.toolName ?? "")) details = entry.message.details;
    } else if (entry.type === "custom_message" && entry.customType === reportType) details = entry.details;
    const record = (details as { call?: unknown } | undefined)?.call;
    if (isCallRecord(record)) byId.set(record.id, record);
  }
  return [...byId.values()];
}

/** A run of a session that ended while the run was queued or running comes back as stopped. */
function restoredStatus(status: RunStatus): Exclude<RunStatus, "queued" | "running"> {
  return status === "queued" || status === "running" ? "stopped" : status;
}

function restoreRun(r: RunRecord, call: SubagentCall): SubagentRun {
  const status = restoredStatus(r.status);
  // A start record predates the spawn: a session file on disk means the child did start.
  const started = r.started === true || existsSync(r.sessionFile);
  const result = started
    ? createPlaceholderResult({
        agent: r.agent,
        task: r.task,
        model: r.model,
        exitCode: status === "completed" ? 0 : 1,
        startTime: r.startTime,
        endTime: r.endTime,
        progressOverrides: { status },
      })
    : undefined;
  if (result) {
    if (r.usage) result.usage = r.usage;
    result.output = r.lastMessage ?? "";
    result.finalAnswer = r.lastMessage || undefined;
  }
  return {
    id: r.id,
    callId: call.id,
    agent: r.agent,
    task: r.task ?? "",
    cwd: r.cwd,
    sessionFile: r.sessionFile,
    isFork: r.isFork === true,
    model: r.model,
    modelIgnored: undefined,
    status,
    stopRequested: false,
    started,
    background: call.background,
    result,
    handle: undefined,
    queuedMessages: [],
    transcript: createTranscript(),
    deliveredAnswer: r.deliveredAnswer,
    restored: true,
  };
}

/** Rebuild the registry from recorded calls (oldest first). A run that a later call continued is
 *  listed under both: the earlier call keeps how it ended there. */
export function restoreCalls(records: readonly CallRecord[]): void {
  if (records.length === 0) return;
  const runs = new Map<string, { run: SubagentRun; call: SubagentCall }>();
  const calls: SubagentCall[] = [];
  for (const record of records) {
    const call: SubagentCall = {
      id: record.id,
      mode: record.mode,
      runIds: [],
      background: record.background === true,
      state: "finished",
      delivered: true,
      triggerTurn: true,
      finished: undefined,
      snapshots: new Map(),
    };
    for (const r of record.runs) {
      const earlier = runs.get(r.id);
      if (earlier) earlier.call.snapshots.set(r.id, earlier.run);
      runs.set(r.id, { run: restoreRun(r, call), call });
      call.runIds.push(r.id);
    }
    calls.push(call);
  }
  restoreRegistry(
    calls,
    [...runs.values()].map((entry) => entry.run),
  );
}

// ── transcripts of restored runs ─────────────────────────────────────────────

/** Why a restored run's transcript could not be read (absent = read, or not tried yet). */
const loadFailures = new WeakMap<SubagentRun, string>();
const loaded = new WeakSet<SubagentRun>();

interface SessionFileEntry {
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
    toolCallId?: string;
    toolName?: string;
    details?: unknown;
    isError?: boolean;
  };
}

/** The stream events a session-file entry stands for (what the live child would have emitted). */
function entryEvents(entry: SessionFileEntry): TranscriptEvent[] {
  if (entry.type === "compaction") return [{ type: "compaction_start" }, { type: "compaction_end" }];
  const message = entry.message;
  if (entry.type !== "message" || !message) return [];
  if (message.role === "toolResult") {
    return [
      {
        type: "tool_execution_end",
        toolCallId: message.toolCallId,
        toolName: message.toolName,
        result: { content: message.content, details: message.details },
        isError: message.isError === true,
      },
    ];
  }
  const events: TranscriptEvent[] = [{ type: "message_end", message }];
  if (message.role === "assistant" && Array.isArray(message.content)) {
    for (const block of message.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
      if (block?.type !== "toolCall") continue;
      events.push({
        type: "tool_execution_start",
        toolCallId: block.id,
        toolName: block.name,
        args: (block.arguments ?? {}) as Record<string, unknown>,
      });
    }
  }
  return events;
}

/** Fill a restored run's transcript from its session file (once; the file is the full record, so
 *  it replaces what streamed since). Returns why it could not be read, if it could not. */
export function loadRestoredTranscript(run: SubagentRun): string | undefined {
  if (!run.restored || loaded.has(run)) return loadFailures.get(run);
  loaded.add(run);
  let text: string;
  try {
    text = readFileSync(run.sessionFile, "utf-8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    loadFailures.set(run, reason);
    return reason;
  }
  run.transcript.items.length = 0;
  run.transcript.dropped = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: SessionFileEntry;
    try {
      entry = JSON.parse(line) as SessionFileEntry;
    } catch {
      continue;
    }
    for (const event of entryEvents(entry)) appendTranscriptEvent(run.transcript, event);
  }
  return undefined;
}
