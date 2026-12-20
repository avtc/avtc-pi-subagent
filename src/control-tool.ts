// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * `subagent_control` — lets the agent manage the subagents of its session: list them, steer a
 * running or queued one, stop a run or a whole call, and continue a run (a follow-up message for a
 * running RPC child; a message held until a queued one starts; a resumed session for a finished or
 * stopped one). Registered in the root session only.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type TUnsafe, Type } from "typebox";
import { renderControlCall, renderControlResult } from "./control-render.js";
import { type DispatchEnv, planContinue, runCall, startBackgroundCall } from "./dispatch.js";
import { buildStartedText, describeModel, reportCall } from "./report.js";
import { type CallRecord, callRecord } from "./run-records.js";
import {
  activeRuns,
  getCall,
  getRun,
  isTerminal,
  listRuns,
  queueMessage,
  requestStop,
  runsOf,
  type SubagentCall,
  type SubagentRun,
  steerRun,
} from "./run-registry.js";
import { compileQuery, formatSearchList, listLine, SEARCH_TIMEOUT_MS, searchRuns } from "./run-search.js";
import type { BackgroundStartDetails, SubagentDetails, ThemeLike } from "./types.js";

const CONTROL_DESCRIPTION =
  "Manage subagents of this session. Actions: list — every subagent with id, status, model, and session file, or only those matching a regex query; steer — send a message to a running or queued subagent: a running one applies it at its next turn boundary (RPC spawn mode only), a queued one gets it with its task when it starts; stop — stop a running or queued subagent (subagent id) or all subagents of a call (call id); continue — send a new message to a subagent: a running one handles it after its current turn, a queued one gets it with its task when it starts, a finished or stopped one resumes its session.";

const ACTIONS = ["list", "steer", "stop", "continue"] as const;
type ControlAction = (typeof ACTIONS)[number];

/** `StringEnum`'s schema (`{ type: "string", enum: [...] }`, kept as it is at run time) carrying the
 *  enum's type, which a tool's parameters are typed from. The schema's own type does not name the
 *  enum's members to the type check, so the type is stated here. */
function stringEnumParam<T extends readonly string[]>(values: T, description: string): TUnsafe<T[number]> {
  return StringEnum(values, { description }) as unknown as TUnsafe<T[number]>;
}

const ACTION_PARAM = stringEnumParam(ACTIONS, "What to do: list, steer, stop, or continue.");
const ID_PARAM = Type.Optional(Type.String({ description: "Subagent id (steer, stop, continue) or call id (stop)." }));
const MESSAGE_PARAM = Type.Optional(Type.String({ description: "Message for the subagent (steer, continue)." }));
const QUERY_PARAM = Type.Optional(
  Type.String({
    description:
      "Regex (JS) for list: only the subagents whose id, agent, task, status, model, call id, session file, or last message match. A pattern that runs too long is stopped; the matches found so far are listed with a note to narrow the query.",
  }),
);

const ControlParams = Type.Object({
  action: ACTION_PARAM,
  id: ID_PARAM,
  message: MESSAGE_PARAM,
  query: QUERY_PARAM,
  model: Type.Optional(
    Type.String({ description: "Optional model override for subagent over the user's configuration." }),
  ),
});

/** The schema without `model` — registered while the agent model override is off. */
const ControlParamsNoModel = Type.Object({
  action: ACTION_PARAM,
  id: ID_PARAM,
  message: MESSAGE_PARAM,
  query: QUERY_PARAM,
});

/** The parameter schema to register (the no-model schema is a strict subset of the full one). */
export function controlParamsFor(withModel: boolean): typeof ControlParams {
  return withModel ? ControlParams : (ControlParamsNoModel as unknown as typeof ControlParams);
}

/** What the control tool needs from the extension: a dispatch context for the calling session
 *  (continue starts a call) and whether calls run in the background. */
export interface ControlToolDeps {
  dispatchEnv(ctx: ExtensionContext): DispatchEnv;
  isBackground(): boolean;
}

/** Result details: the started call for a background continue (rendered like a subagent call). */
export interface ControlDetails {
  background?: BackgroundStartDetails;
  results?: SubagentDetails["results"];
  /** The record of the call this action started or finished (lists it again after a resume). */
  call?: CallRecord;
}

type ControlResult = { content: Array<{ type: "text"; text: string }>; details: ControlDetails; isError?: boolean };

const ok = (text: string, details: ControlDetails): ControlResult => ({ content: [{ type: "text", text }], details });
const fail = (text: string): ControlResult => ({ content: [{ type: "text", text }], details: {}, isError: true });

const NO_DETAILS: ControlDetails = {};
const NO_UPDATES = undefined;

function plural(n: number): string {
  return `${n} ${n === 1 ? "subagent" : "subagents"}`;
}

function notRunning(run: SubagentRun): ControlResult {
  return fail(`Subagent ${run.id} is not running (status: ${run.status}).`);
}

/** The list: every run, or only those matching a regex query. */
async function list(query: string | undefined): Promise<ControlResult> {
  const runs = listRuns();
  if (runs.length === 0) return ok("No subagents in this session.", NO_DETAILS);
  if (!query) return ok(["Subagents in this session:", ...runs.map(listLine)].join("\n"), NO_DETAILS);
  const compiled = compileQuery(query);
  if ("error" in compiled) return fail(compiled.error);
  const found = await searchRuns(runs, compiled.regex, SEARCH_TIMEOUT_MS);
  if ("error" in found) return fail(found.error);
  return ok(formatSearchList(query, runs, found), NO_DETAILS);
}

/** Look up the run an action targets, reporting a call id or an unknown id. */
function targetRun(id: string): SubagentRun | ControlResult {
  const run = getRun(id);
  if (run) return run;
  if (getCall(id)) return fail(`${id} is a call id; steer and continue need a subagent id.`);
  return fail(`Unknown id: ${id}. Use action list to see subagent and call ids.`);
}

/** The answer to a message held for a run that waits to start. */
function queued(run: SubagentRun): ControlResult {
  return ok(`Message queued for ${run.id}; the subagent gets it with its task when it starts.`, NO_DETAILS);
}

function steer(run: SubagentRun, message: string): ControlResult {
  const outcome = steerRun(run, message);
  if (outcome === "queued") return queued(run);
  if (outcome === "json-mode") return fail(`Steering needs RPC spawn mode; subagent ${run.id} runs in JSON mode.`);
  if (outcome === "not-running") return notRunning(run);
  return ok(`Message sent to ${run.id}; it applies at the subagent's next turn boundary.`, NO_DETAILS);
}

/** Stop `runs` (all of one call). When that ends a background call, the call's report is returned
 *  inline instead of being sent as a follow-up (the agent asked for it; no extra turn). */
async function stopRuns(call: SubagentCall, runs: SubagentRun[]): Promise<string | undefined> {
  const stopping = new Set(runs.map((r) => r.id));
  for (const run of runs) requestStop(run);
  // The call ends now when nothing else will run: for a chain, every step before the first
  // stopped one is done (the steps after it are skipped); otherwise every other run is done.
  const all = runsOf(call);
  const firstStopped = all.findIndex((r) => stopping.has(r.id));
  const finalizes =
    call.mode === "chain"
      ? all.slice(0, firstStopped).every(isTerminal)
      : all.every((r) => stopping.has(r.id) || isTerminal(r));
  if (!call.background || !finalizes) return undefined;
  call.delivered = true;
  await call.finished;
  return reportCall(call, runsOf(call));
}

async function stop(id: string): Promise<ControlResult> {
  const call = getCall(id);
  if (call) {
    const active = activeRuns(call);
    if (active.length === 0) return fail(`Call ${id} has no running subagents.`);
    const report = await stopRuns(call, active);
    const head = `Stopped call ${id} (${plural(active.length)}).`;
    return ok(report ? `${head}\n\n${report}` : head, report ? { call: callRecord(call) } : NO_DETAILS);
  }
  const run = getRun(id);
  if (!run) return fail(`Unknown id: ${id}. Use action list to see subagent and call ids.`);
  const owner = getCall(run.callId);
  if (isTerminal(run) || !owner) return notRunning(run);
  const report = await stopRuns(owner, [run]);
  if (report) return ok(`Stopped ${run.id}.\n\n${report}`, { call: callRecord(owner) });
  return ok(
    owner.background
      ? `Stopped ${run.id}. The report for call ${owner.id} arrives when its other subagents finish.`
      : `Stopped ${run.id}.`,
    NO_DETAILS,
  );
}

async function continueRun(
  run: SubagentRun,
  message: string,
  model: string | undefined,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  deps: ControlToolDeps,
): Promise<ControlResult> {
  if (queueMessage(run, message)) return queued(run);
  if (run.status === "running" && run.handle) {
    if (run.handle.spawnMode === "json") {
      return fail(`Subagent ${run.id} is still running in JSON mode and cannot receive messages; wait for its report.`);
    }
    if (!run.handle.followUp(message)) return notRunning(run);
    return ok(
      `Message queued for ${run.id}; it is handled after the current turn, and the answer arrives in the report for call ${run.callId}.`,
      NO_DETAILS,
    );
  }
  if (!isTerminal(run) || !run.started) return notRunning(run);

  const env = deps.dispatchEnv(ctx);
  const background = deps.isBackground();
  const plan = planContinue(run, message, model, env, background);
  if (background) {
    startBackgroundCall(plan, env);
    return ok(buildStartedText(plan.call, [run]), {
      background: {
        callId: plan.call.id,
        runs: [{ id: run.id, agent: run.agent, model: describeModel(run.model, run.modelIgnored) }],
      },
      call: callRecord(plan.call),
    });
  }
  const results = await runCall(plan, env, signal, NO_UPDATES);
  const report = reportCall(plan.call, runsOf(plan.call));
  return {
    ...ok(report, { results, call: callRecord(plan.call) }),
    ...(run.status === "completed" ? {} : { isError: true }),
  };
}

/** Build the `subagent_control` tool. */
export function createControlTool(deps: ControlToolDeps): ToolDefinition<typeof ControlParams, ControlDetails> {
  return {
    name: "subagent_control",
    label: "Subagent control",
    description: CONTROL_DESCRIPTION,
    parameters: ControlParams,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const action: ControlAction = params.action;
      if (action === "list") return list(params.query);
      if (!params.id) return fail(`Missing id for action ${action}.`);
      if (action === "stop") return stop(params.id);
      if (!params.message) return fail(`Missing message for action ${action}.`);
      const run = targetRun(params.id);
      if (!("agent" in run)) return run;
      if (action === "steer") return steer(run, params.message);
      return continueRun(run, params.message, params.model, signal, ctx, deps);
    },

    renderCall(args, theme, context) {
      return renderControlCall(args, theme as ThemeLike, context.expanded);
    },

    renderResult(result, options, theme) {
      return renderControlResult(result, options.expanded, theme as ThemeLike);
    },
  };
}
