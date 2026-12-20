// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * Session-scoped registry of subagent calls and runs.
 *
 * Every subagent the session dispatches (foreground or background) is recorded here with a short
 * per-session id (`s` + a counter for runs, `c` + a counter for calls), so the agent and the user
 * can refer to it later (list / steer / stop / continue, the panel, reports).
 *
 * The registry lives on `globalThis`: a `/reload` re-evaluates this module but keeps the process
 * (and the subagent child processes) alive, so background runs started before the reload stay
 * visible and controllable afterwards. The shared process registry (exit cleanup) and the
 * concurrency gate live here for the same reason — a run that survives a reload must keep its
 * concurrency slot and stay in the cleanup set.
 */

import { ConcurrencyGate } from "./concurrency.js";
import { ProcessRegistry } from "./lifecycle.js";
import type { IgnoredModelRequest } from "./model-resolution.js";
import type { RunHandle } from "./process-runner.js";
import type { ReportDetails } from "./report.js";
import { createTranscript, type Transcript } from "./transcript.js";
import type { ExecutionMode, SingleResult } from "./types.js";

/** Lifecycle of one subagent run. `queued` = not started yet (waiting for a concurrency slot or
 *  for the previous chain step); `skipped` = a chain step that never ran. */
export type RunStatus = "queued" | "running" | "completed" | "failed" | "stopped" | "skipped";

/** One subagent session. */
export interface SubagentRun {
  readonly id: string;
  /** The call currently (or last) driving this run. */
  callId: string;
  /** Dispatched agent name (including a `-fork` suffix). */
  readonly agent: string;
  /** The task as sent (chain steps: after `{previous}` substitution once the step starts). */
  task: string;
  /** Requested working directory (`undefined` = the session's cwd). */
  readonly cwd: string | undefined;
  /** The child's session file (known before the child starts). */
  readonly sessionFile: string;
  readonly isFork: boolean;
  /** The model the run (or its latest continuation) starts with. */
  model: string | undefined;
  modelIgnored: IgnoredModelRequest | undefined;
  status: RunStatus;
  /** Stop requested before the run started (e.g. a later chain step); it never starts. */
  stopRequested: boolean;
  /** Whether the child process was started (a session file exists). */
  started: boolean;
  background: boolean;
  /** Live result snapshot (progress, usage, output) — set once the run starts. */
  result: SingleResult | undefined;
  /** Control handle while the run is queued or running. */
  handle: RunHandle | undefined;
  /** Messages sent while the run waited to start; it gets them with its task when it starts.
   *  Undefined on a run recorded before a /reload by a module instance that does not read them
   *  (that instance starts the run), so such a run takes no messages. */
  queuedMessages?: string[];
  /** The conversation as it streams (panel full view). */
  readonly transcript: Transcript;
  /** The last message of this run that reached the agent (in a report or a tool result). */
  deliveredAnswer: string | undefined;
  /** Rebuilt from the session's records after a resume (its transcript is read from its session file). */
  readonly restored: boolean;
}

/** One `subagent` tool call (or one `continue`) and the runs it drives. */
export interface SubagentCall {
  readonly id: string;
  readonly mode: ExecutionMode;
  readonly runIds: string[];
  readonly background: boolean;
  state: "active" | "finished" | "abandoned";
  /** Whether the call's outcome reached the agent (follow-up report, or inline in a tool result). */
  delivered: boolean;
  /** Whether its follow-up report starts the agent's turn (not for calls the user started). */
  triggerTurn: boolean;
  /** Settles when every run of a background call is terminal. */
  finished: Promise<void> | undefined;
  /** Final state of runs that a later call continued (so this call's report stays its own). */
  snapshots: Map<string, SubagentRun>;
}

/** A finished background call's report, as delivered to the session. */
export interface ReportMessage {
  text: string;
  details: ReportDetails;
  /** Start the agent's turn with it (otherwise it joins the chat and the agent's next context). */
  triggerTurn: boolean;
}

/** Fields the dispatcher supplies when it records a run. */
export interface NewRun {
  agent: string;
  task: string;
  cwd: string | undefined;
  sessionFile: string;
  isFork: boolean;
  model: string | undefined;
  modelIgnored: IgnoredModelRequest | undefined;
}

interface RegistryState {
  version: number;
  runs: Map<string, SubagentRun>;
  calls: Map<string, SubagentCall>;
  runCounter: number;
  callCounter: number;
  processes: ProcessRegistry;
  gate: ConcurrencyGate;
  /** Concurrency limit source — rebound by every activation (the settings accessor of the
   *  module instance that is current after a reload). */
  getLimit: () => number;
  /** Delivers a report to the current session; `null` between activations (e.g. during a
   *  /reload), when reports queue in `pendingReports`. */
  sink: ((report: ReportMessage) => void) | null;
  pendingReports: ReportMessage[];
  /** Notified when runs are added or change status (UI refresh). */
  listeners: Set<() => void>;
}

const REGISTRY_KEY = "__piSubagentRunRegistry";
/** Set once the process exit hook is installed (kept outside the state, which resets and is versioned). */
const EXIT_HOOK_KEY = "__piSubagentExitHook";
/** Bumped when the stored shape changes incompatibly; a mismatched record is replaced. */
const REGISTRY_VERSION = 1;

type GlobalWithRegistry = typeof globalThis & { [REGISTRY_KEY]?: RegistryState; [EXIT_HOOK_KEY]?: boolean };

/** Default limit until an activation binds the settings-backed one. */
const UNBOUND_LIMIT = Number.MAX_SAFE_INTEGER;

function createState(): RegistryState {
  const state: RegistryState = {
    version: REGISTRY_VERSION,
    runs: new Map(),
    calls: new Map(),
    runCounter: 0,
    callCounter: 0,
    processes: new ProcessRegistry(),
    gate: new ConcurrencyGate(() => state.getLimit()),
    getLimit: () => UNBOUND_LIMIT,
    sink: null,
    pendingReports: [],
    listeners: new Set(),
  };
  return state;
}

function state(): RegistryState {
  const g = globalThis as GlobalWithRegistry;
  let s = g[REGISTRY_KEY];
  if (!s || s.version !== REGISTRY_VERSION) {
    s = createState();
    g[REGISTRY_KEY] = s;
  }
  return s;
}

/** The process-wide child-process registry. Installs (once per process) the exit hook that
 *  terminates every still-running subagent child. */
export function sharedProcessRegistry(): ProcessRegistry {
  const g = globalThis as GlobalWithRegistry;
  if (!g[EXIT_HOOK_KEY]) {
    g[EXIT_HOOK_KEY] = true;
    process.on("exit", () => state().processes.terminateAll());
  }
  return state().processes;
}

/** The process-wide concurrency gate, its limit read through `getLimit` (rebound per activation). */
export function sharedGate(getLimit: () => number): ConcurrencyGate {
  const s = state();
  s.getLimit = getLimit;
  return s.gate;
}

/** Record a new call. */
export function createCall(mode: ExecutionMode, background: boolean): SubagentCall {
  const s = state();
  s.callCounter += 1;
  const call: SubagentCall = {
    id: `c${s.callCounter}`,
    mode,
    runIds: [],
    background,
    state: "active",
    delivered: false,
    triggerTurn: true,
    finished: undefined,
    snapshots: new Map(),
  };
  s.calls.set(call.id, call);
  return call;
}

/** Forget a call that never started (its planning failed), with its runs. */
export function discardCall(call: SubagentCall): void {
  const s = state();
  for (const id of call.runIds) s.runs.delete(id);
  s.calls.delete(call.id);
  notifyRegistryChange();
}

/** Record a new run under `call` (status `queued`). */
export function createRun(call: SubagentCall, init: NewRun): SubagentRun {
  const s = state();
  s.runCounter += 1;
  const run: SubagentRun = {
    id: `s${s.runCounter}`,
    callId: call.id,
    ...init,
    status: "queued",
    stopRequested: false,
    started: false,
    background: call.background,
    result: undefined,
    handle: undefined,
    queuedMessages: [],
    transcript: createTranscript(),
    deliveredAnswer: undefined,
    restored: false,
  };
  s.runs.set(run.id, run);
  call.runIds.push(run.id);
  notifyRegistryChange();
  return run;
}

/** Subscribe to run additions / status changes; returns the unsubscribe function. */
export function onRegistryChange(listener: () => void): () => void {
  const listeners = state().listeners;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tell subscribers that runs changed. A failing listener does not affect the others. */
export function notifyRegistryChange(): void {
  for (const listener of [...state().listeners]) {
    try {
      listener();
    } catch {
      // UI refresh failures must never break dispatch.
    }
  }
}

/** The runs of `call`, in dispatch order (as they ended within this call, for continued runs). */
export function runsOf(call: SubagentCall): SubagentRun[] {
  const runs = state().runs;
  return call.runIds
    .map((id) => call.snapshots.get(id) ?? runs.get(id))
    .filter((r): r is SubagentRun => r !== undefined);
}

/** A run by id. */
export function getRun(id: string): SubagentRun | undefined {
  return state().runs.get(id);
}

/** A call by id. */
export function getCall(id: string): SubagentCall | undefined {
  return state().calls.get(id);
}

/** Every call of this session, oldest first. */
export function listCalls(): SubagentCall[] {
  return [...state().calls.values()];
}

/** Every run of this session, oldest first. */
export function listRuns(): SubagentRun[] {
  return [...state().runs.values()];
}

// ── run operations (shared by subagent_control and the subagents panel) ─────────

/** Statuses after which a run no longer changes. */
const TERMINAL: ReadonlySet<RunStatus> = new Set<RunStatus>(["completed", "failed", "stopped", "skipped"]);

/** Whether a run no longer changes (finished, failed, stopped, or skipped). */
export function isTerminal(run: SubagentRun): boolean {
  return TERMINAL.has(run.status);
}

/** The runs of `call` that are still queued or running. */
export function activeRuns(call: SubagentCall): SubagentRun[] {
  return runsOf(call).filter((run) => !isTerminal(run));
}

/** Ask a queued or running run to stop (a queued one never starts). False when it already ended. */
export function requestStop(run: SubagentRun): boolean {
  if (isTerminal(run)) return false;
  run.stopRequested = true;
  run.handle?.stop();
  return true;
}

/** Whether `run` is waiting to start, will start (no stop was requested), and gets the messages
 *  held for it when it does. */
function waitsToStart(run: SubagentRun): boolean {
  return run.status === "queued" && !run.stopRequested && run.queuedMessages !== undefined;
}

/** Whether a message can be steered into `run` now: running in RPC spawn mode, or waiting to start. */
export function canSteer(run: SubagentRun): boolean {
  return waitsToStart(run) || (run.status === "running" && run.handle?.spawnMode === "rpc");
}

/** Hold `message` for a run that waits to start: it gets the message with its task when it starts.
 *  False when the run is not waiting to start. */
export function queueMessage(run: SubagentRun, message: string): boolean {
  if (!waitsToStart(run)) return false;
  run.queuedMessages?.push(message);
  return true;
}

/** Steer `run` with `message`: a running run applies it at its next turn boundary (RPC spawn mode),
 *  a run waiting to start gets it with its task. */
export function steerRun(run: SubagentRun, message: string): "sent" | "queued" | "not-running" | "json-mode" {
  if (queueMessage(run, message)) return "queued";
  if (run.status !== "running" || !run.handle) return "not-running";
  if (run.handle.spawnMode === "json") return "json-mode";
  return run.handle.steer(message) ? "sent" : "not-running";
}

/** Replace the (empty) record with calls and runs restored from the session; new ids continue after
 *  the highest restored ones. */
export function restoreRegistry(calls: readonly SubagentCall[], runs: readonly SubagentRun[]): void {
  const s = state();
  const idNumber = (id: string) => Number.parseInt(id.slice(1), 10) || 0;
  for (const call of calls) {
    s.calls.set(call.id, call);
    s.callCounter = Math.max(s.callCounter, idNumber(call.id));
  }
  for (const run of runs) {
    s.runs.set(run.id, run);
    s.runCounter = Math.max(s.runCounter, idNumber(run.id));
  }
  notifyRegistryChange();
}

/** Move a finished / stopped run into `call` to continue its session: the previous call keeps a
 *  snapshot of how the run ended there, and the run restarts as `queued` with `model`. */
export function moveRunToCall(
  run: SubagentRun,
  call: SubagentCall,
  model: string | undefined,
  modelIgnored: IgnoredModelRequest | undefined,
): void {
  const previous = state().calls.get(run.callId);
  if (previous) previous.snapshots.set(run.id, { ...run });
  run.callId = call.id;
  run.status = "queued";
  run.stopRequested = false;
  run.background = call.background;
  run.result = undefined;
  run.model = model;
  run.modelIgnored = modelIgnored;
  call.runIds.push(run.id);
  notifyRegistryChange();
}

/** Deliver a report through the bound sink, or queue it until a sink is bound. A sink that throws
 *  keeps the report queued for the next binding. */
export function deliverReport(report: ReportMessage): void {
  const s = state();
  if (!s.sink) {
    s.pendingReports.push(report);
    return;
  }
  try {
    s.sink(report);
  } catch {
    s.pendingReports.push(report);
  }
}

/** Bind the current session's report sink and flush the reports queued while none was bound. */
export function bindReportSink(sink: (report: ReportMessage) => void): void {
  const s = state();
  s.sink = sink;
  for (const report of s.pendingReports.splice(0)) deliverReport(report);
}

/** Unbind the sink (the session that owned it is going away); later reports queue. */
export function unbindReportSink(): void {
  state().sink = null;
}

/**
 * End the session's subagent work (the session is replaced or pi quits): stop every run that is
 * still queued or running, mark active calls abandoned so their reports are never delivered (they
 * would land in another session), and start a fresh, empty record for the next session. The
 * process registry, the concurrency gate, and the exit hook stay.
 */
export function abandonSession(): void {
  const s = state();
  for (const call of s.calls.values()) {
    if (call.state === "active") call.state = "abandoned";
  }
  for (const run of s.runs.values()) requestStop(run);
  s.runs = new Map();
  s.calls = new Map();
  s.runCounter = 0;
  s.callCounter = 0;
  s.pendingReports = [];
  notifyRegistryChange();
}

/** @internal Test-only: drop all calls/runs, reset the id counters, and start a fresh gate and
 *  process registry (the exit hook installed by a previous state stays harmless). */
export function _resetRunRegistry(): void {
  (globalThis as GlobalWithRegistry)[REGISTRY_KEY] = createState();
}
