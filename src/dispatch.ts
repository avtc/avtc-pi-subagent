// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * Subagent call dispatch, split in two phases:
 *
 *  - {@link planCall} turns the tool parameters into a call plan: it picks the mode, applies the
 *    fork-mode naming (suffixing / new+fork duplication), resolves every subagent's model,
 *    prepares every session file, and records the call and its runs in the run registry — all
 *    before any child starts, so ids, models, and session paths are known up front.
 *  - {@link runCall} executes the plan (single / parallel / chain), keeping the registry's run
 *    status and live result snapshot current.
 */

import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AgentConfig } from "./agents.js";
import type { ConcurrencyGate } from "./concurrency.js";
import { applyForkSuffix, createForkedTask, getForkAgentSuffix } from "./fork.js";
import type { ProcessRegistry } from "./lifecycle.js";
import { log } from "./log.js";
import type { IgnoredModelRequest } from "./model-resolution.js";
import {
  agentBlockReason,
  cwdProblem,
  getSubagentSessionFile,
  mapWithConcurrencyLimit,
  NO_STEP,
  type RunSingleAgentOptions,
  runSingleAgent,
} from "./process-runner.js";
import { createPlaceholderResult } from "./progress-tracking.js";
import { buildReportDetails, reportCall } from "./report.js";
import { callRecord } from "./run-records.js";
import {
  createCall,
  createRun,
  deliverReport,
  discardCall,
  moveRunToCall,
  notifyRegistryChange,
  runsOf,
  type SubagentCall,
  type SubagentRun,
} from "./run-registry.js";
import { appendTranscriptEvent } from "./transcript.js";
import type { ExecutionMode, SingleResult, SubagentDetails } from "./types.js";
import { isResultError } from "./types.js";

const moduleLog = log.child("dispatch");

/** A background call runs detached from the tool call's abort signal and update stream. */
const NO_SIGNAL: AbortSignal | undefined = undefined;
const NO_UPDATES: ((partial: AgentToolResult<SubagentDetails>) => void) | undefined = undefined;

/** Max subagents one parallel call may run (after new+fork duplication). */
export const MAX_PARALLEL_TASKS = 16;

/** The model a subagent runs with (after the frontmatter / parent fallback) and, when the agent
 *  requested a different one, why the request was not used. */
export interface ResolvedSubagentModel {
  model: string | undefined;
  ignored: IgnoredModelRequest | undefined;
}

/** One `tasks[]` / `chain[]` item of the tool parameters. */
interface DispatchItem {
  agent: string;
  task: string;
  cwd?: string;
  model?: string;
}

/** The `subagent` tool parameters the dispatcher reads. */
export interface DispatchParams {
  agent?: string;
  task?: string;
  cwd?: string;
  model?: string;
  tasks?: DispatchItem[];
  chain?: DispatchItem[];
}

/** Everything the dispatcher needs from the calling session. */
export interface DispatchEnv {
  /** The session's cwd (default subagent cwd; also keys the session-file folder). */
  cwd: string;
  agents: AgentConfig[];
  runId: string;
  projectAgentsDir: string | null;
  processes: ProcessRegistry;
  gate: ConcurrencyGate;
  /** `disabled-agents` / `hidden-agents` globs (background pre-validation). */
  disabledGlobs: string[];
  hiddenGlobs: string[];
  resolveModel(agentName: string, requested: string | undefined): ResolvedSubagentModel;
  /** Branch the parent session for a `-fork` agent (`undefined` for fresh agents). */
  resolveForkSessionFile(agentName: string, step: number | undefined): Promise<string | undefined>;
  runOptions(
    resolved: ResolvedSubagentModel,
    forkSessionFile: string | undefined,
    sessionFile: string,
  ): RunSingleAgentOptions;
}

/** A run of the plan with what `runSingleAgent` needs besides the registry record. */
interface PlannedRun {
  run: SubagentRun;
  step: number | undefined;
  options: RunSingleAgentOptions;
}

/** A dispatched call: its registry record and its runs, in order. */
export interface CallPlan {
  call: SubagentCall;
  runs: PlannedRun[];
}

export type PlanOutcome =
  | { kind: "plan"; plan: CallPlan }
  | { kind: "invalid-mode" }
  | { kind: "too-many"; count: number }
  | { kind: "rejected"; reason: string };

type OnUpdate = (partial: AgentToolResult<SubagentDetails>) => void;

/** An item resolved to its dispatched agent name, with the step numbers the session-file and
 *  fork-session naming use (they differ for parallel items, as before). */
interface PlanItem {
  agent: string;
  task: string;
  cwd: string | undefined;
  requested: string | undefined;
  step: number | undefined;
  forkStep: number | undefined;
}

/** Check if an agent is eligible for fork-duplication in new+fork mode.
 *  Convention: any agent whose name contains "review" is considered a review agent. */
function isForkableAgent(agentName: string): boolean {
  return agentName.includes("review");
}

/** Pick the mode and the dispatched items, applying fork-mode naming. */
function planItems(
  params: DispatchParams,
):
  | { kind: "items"; mode: ExecutionMode; items: PlanItem[] }
  | { kind: "invalid-mode" }
  | { kind: "too-many"; count: number } {
  const hasChain = (params.chain?.length ?? 0) > 0;
  const hasTasks = (params.tasks?.length ?? 0) > 0;
  const hasSingle = Boolean(params.agent && params.task);
  if (Number(hasChain) + Number(hasTasks) + Number(hasSingle) !== 1) return { kind: "invalid-mode" };

  const forkMode = process.env.PI_SUBAGENT_FORK_MODE;
  const forkSuffix = getForkAgentSuffix();
  const callModel = params.model;

  if (params.chain && hasChain) {
    const items = params.chain.map((step, i) => ({
      agent: applyForkSuffix(step.agent, forkMode),
      task: step.task,
      cwd: step.cwd,
      requested: step.model ?? callModel,
      step: i + 1,
      forkStep: i + 1,
    }));
    return { kind: "items", mode: "chain", items };
  }

  const toParallelItems = (tasks: DispatchItem[]): PlanItem[] =>
    tasks.map((t, index) => ({
      agent: t.agent,
      task: t.task,
      cwd: t.cwd,
      requested: t.model ?? callModel,
      step: NO_STEP,
      forkStep: index,
    }));

  if (params.tasks && hasTasks) {
    // new+fork: add a forked copy of each forkable base agent (fresh and forked both run).
    let effective: DispatchItem[] = params.tasks;
    if (forkMode === "new+fork") {
      const names = new Set(params.tasks.map((t) => t.agent));
      const duplicates = params.tasks
        .filter((t) => !t.agent.endsWith(forkSuffix) && !names.has(t.agent + forkSuffix) && isForkableAgent(t.agent))
        .map((t) => ({ ...t, ...createForkedTask(t.agent, t.task, t.cwd) }));
      effective = [...params.tasks, ...duplicates];
    }
    // fork: suffix every agent name so it encodes fork-ness (config *-fork globs route to
    // fork-safe models). Name-only — the task text is untouched.
    if (forkMode === "fork") effective = effective.map((t) => ({ ...t, agent: applyForkSuffix(t.agent, forkMode) }));
    if (effective.length > MAX_PARALLEL_TASKS) return { kind: "too-many", count: effective.length };
    return { kind: "items", mode: "parallel", items: toParallelItems(effective) };
  }

  const agent = params.agent ?? "";
  const task = params.task ?? "";
  const singleAgentName = applyForkSuffix(agent, forkMode);
  // new+fork: a single review-agent dispatch becomes a 2-task parallel dispatch (base + fork).
  if (forkMode === "new+fork" && !agent.endsWith(forkSuffix) && isForkableAgent(agent)) {
    const forked = createForkedTask(agent, task, params.cwd);
    return {
      kind: "items",
      mode: "parallel",
      items: toParallelItems([
        { agent: singleAgentName, task, cwd: params.cwd },
        { agent: forked.agent, task: forked.task, cwd: forked.cwd },
      ]),
    };
  }
  return {
    kind: "items",
    mode: "single",
    items: [{ agent: singleAgentName, task, cwd: params.cwd, requested: callModel, step: NO_STEP, forkStep: NO_STEP }],
  };
}

/** Plan a call and record it (and its runs) in the run registry. A background call is validated up
 *  front (every agent dispatchable, every cwd usable) and rejected as a whole when any check fails,
 *  so the error reaches the agent now instead of in a later report. */
export async function planCall(params: DispatchParams, env: DispatchEnv, background: boolean): Promise<PlanOutcome> {
  const picked = planItems(params);
  if (picked.kind !== "items") return picked;
  if (background) {
    for (const item of picked.items) {
      const reason =
        agentBlockReason(env.agents, item.agent, env.disabledGlobs, env.hiddenGlobs) ??
        cwdProblem(path.resolve(item.cwd ?? env.cwd));
      if (reason) return { kind: "rejected", reason };
    }
  }
  const call = createCall(picked.mode, background);
  const runs: PlannedRun[] = [];
  try {
    for (const item of picked.items) {
      const resolved = env.resolveModel(item.agent, item.requested);
      const forkSessionFile = await env.resolveForkSessionFile(item.agent, item.forkStep);
      const sessionFile = forkSessionFile ?? getSubagentSessionFile(env.cwd, env.runId, item.agent, item.step);
      const run = createRun(call, {
        agent: item.agent,
        task: item.task,
        cwd: item.cwd,
        sessionFile,
        isFork: forkSessionFile !== undefined,
        model: resolved.model,
        modelIgnored: resolved.ignored,
      });
      runs.push({ run, step: item.step, options: env.runOptions(resolved, forkSessionFile, sessionFile) });
    }
  } catch (error) {
    // Nothing started: leave no active call or queued runs behind.
    discardCall(call);
    throw error;
  }
  return { kind: "plan", plan: { call, runs } };
}

/** Run one planned subagent, keeping its registry record current. */
async function runOne(
  planned: PlannedRun,
  task: string,
  env: DispatchEnv,
  signal: AbortSignal | undefined,
  onPartial: OnUpdate | undefined,
  makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
  const { run } = planned;
  run.task = task;
  if (run.stopRequested) {
    // Stopped before it started (e.g. a later chain step): never spawn it.
    const stopped = createPlaceholderResult({
      agent: run.agent,
      task,
      exitCode: 1,
      progressOverrides: { status: "stopped" },
    });
    run.result = stopped;
    run.status = "stopped";
    notifyRegistryChange();
    return stopped;
  }
  const options: RunSingleAgentOptions = {
    ...planned.options,
    onHandle: (handle) => {
      run.handle = handle;
    },
    onStart: (live) => {
      run.status = "running";
      run.started = true;
      run.result = live;
      notifyRegistryChange();
    },
    onEvent: (event) => appendTranscriptEvent(run.transcript, event),
  };
  try {
    const result = await runSingleAgent(
      env.cwd,
      env.agents,
      run.agent,
      task,
      run.cwd,
      planned.step,
      signal,
      (partial) => {
        const current = partial.details?.results[0];
        if (current) run.result = current;
        onPartial?.(partial);
      },
      makeDetails,
      env.processes,
      env.gate,
      env.runId,
      options,
    );
    run.result = result;
    run.status = result.progress.status === "stopped" ? "stopped" : isResultError(result) ? "failed" : "completed";
    return result;
  } catch (err) {
    run.status = signal?.aborted ? "stopped" : "failed";
    throw err;
  } finally {
    run.handle = undefined;
    notifyRegistryChange();
  }
}

/** Execute a planned call; returns the results in run order (a stopped chain returns the steps
 *  that ran; the rest are marked `skipped`). Throws when the run is aborted via `signal`. */
export async function runCall(
  plan: CallPlan,
  env: DispatchEnv,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdate | undefined,
): Promise<SingleResult[]> {
  const mode = plan.call.mode;
  const makeDetails = (results: SingleResult[]): SubagentDetails => ({
    mode,
    projectAgentsDir: env.projectAgentsDir,
    results,
  });
  try {
    if (mode === "chain") return await runChain(plan, env, signal, onUpdate, makeDetails);
    if (mode === "single") {
      const only = plan.runs[0];
      return [await runOne(only, only.run.task, env, signal, onUpdate, makeDetails)];
    }
    return await runParallel(plan, env, signal, onUpdate, makeDetails);
  } finally {
    // An abandoned call (its session went away) stays abandoned: its report is never delivered.
    if (plan.call.state === "active") plan.call.state = "finished";
  }
}

/** Statuses after which a run no longer changes. */
const TERMINAL: ReadonlySet<string> = new Set(["completed", "failed", "stopped", "skipped"]);

/** Whether a run no longer changes (finished, failed, stopped, or skipped). */
export function isTerminal(run: SubagentRun): boolean {
  return TERMINAL.has(run.status);
}

/** No fork session to branch: a continued fork run reuses its own session file. */
const NO_FORK_SESSION: string | undefined = undefined;

/**
 * Plan the continuation of a finished / stopped run: a new single-run call that resumes the run's
 * session with `message`. The run keeps its id, agent, cwd, session file and fork-ness; its model
 * is the requested one when it is usable (checked like a dispatch), otherwise the model it last ran.
 */
export function planContinue(
  run: SubagentRun,
  message: string,
  requested: string | undefined,
  env: DispatchEnv,
  background: boolean,
): CallPlan {
  // Without a usable request the run keeps the model it last ran (re-resolving could rotate it).
  const previous = run.result?.model ?? run.model;
  let resolved: ResolvedSubagentModel = { model: previous, ignored: undefined };
  if (requested) {
    const fromRequest = env.resolveModel(run.agent, requested);
    resolved = fromRequest.ignored ? { model: previous, ignored: fromRequest.ignored } : fromRequest;
  }
  const call = createCall("single", background);
  moveRunToCall(run, call, resolved.model, resolved.ignored);
  const options = { ...env.runOptions(resolved, NO_FORK_SESSION, run.sessionFile), isFork: run.isFork, message };
  return { call, runs: [{ run, step: NO_STEP, options }] };
}

/** Deliver a finished call's report unless it was already delivered (e.g. inline in a stop result)
 *  or abandoned (its session went away). */
function deliverCallReport(call: SubagentCall): void {
  if (call.delivered || call.state === "abandoned") return;
  call.delivered = true;
  const runs = runsOf(call);
  const text = reportCall(call, runs); // first: records which answers reach the agent
  deliverReport({
    text,
    details: { ...buildReportDetails(call, runs), call: callRecord(call) },
    triggerTurn: call.triggerTurn,
  });
}

/** Run a planned call detached from the tool call; its report is delivered when every run is
 *  terminal. Background runs never see the parent's abort signal (Esc does not stop them). */
export function startBackgroundCall(plan: CallPlan, env: DispatchEnv): void {
  plan.call.finished = runCall(plan, env, NO_SIGNAL, NO_UPDATES)
    .then(
      () => undefined,
      (err: unknown) => {
        moduleLog.error(`Background subagent call ${plan.call.id} failed unexpectedly`, err);
        for (const planned of plan.runs) {
          if (!isTerminal(planned.run)) planned.run.status = "failed";
        }
      },
    )
    .then(() => deliverCallReport(plan.call));
}

async function runChain(
  plan: CallPlan,
  env: DispatchEnv,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdate | undefined,
  makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult[]> {
  const results: SingleResult[] = [];
  let previousOutput = "";
  for (let i = 0; i < plan.runs.length; i++) {
    const planned = plan.runs[i];
    const task = planned.run.task.replace(/\{previous\}/g, previousOutput);
    const chainUpdate: OnUpdate | undefined = onUpdate
      ? (partial) => {
          if (signal?.aborted) return;
          const current = partial.details?.results[0];
          if (current) onUpdate({ content: partial.content, details: makeDetails([...results, current]) });
        }
      : undefined;
    const result = await runOne(planned, task, env, signal, chainUpdate, makeDetails);
    results.push(result);
    if (isResultError(result)) {
      for (const rest of plan.runs.slice(i + 1)) rest.run.status = "skipped";
      notifyRegistryChange();
      break;
    }
    previousOutput = result.output || "";
  }
  return results;
}

async function runParallel(
  plan: CallPlan,
  env: DispatchEnv,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdate | undefined,
  makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult[]> {
  const allResults: SingleResult[] = plan.runs.map((p) =>
    createPlaceholderResult({ agent: p.run.agent, task: p.run.task, exitCode: -1 }),
  );
  const emit = () => {
    if (signal?.aborted || !onUpdate) return;
    const running = allResults.filter((r) => r.exitCode === -1).length;
    const done = allResults.length - running;
    onUpdate({
      content: [{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running...` }],
      details: makeDetails([...allResults]),
    });
  };
  return mapWithConcurrencyLimit(plan.runs, plan.runs.length, async (planned, index) => {
    const result = await runOne(
      planned,
      planned.run.task,
      env,
      signal,
      (partial) => {
        if (partial.details?.results[0]) {
          allResults[index] = partial.details.results[0];
          emit();
        }
      },
      makeDetails,
    );
    allResults[index] = result;
    emit();
    return result;
  });
}
