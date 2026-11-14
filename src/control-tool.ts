// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * `subagent_control` — lets the agent manage the subagents of its session: list them, steer a
 * running one, stop a run or a whole call, and continue a run (a follow-up message for a running
 * RPC child; a resumed session for a finished or stopped one). Registered in the root session only.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { type DispatchEnv, isTerminal, planContinue, runCall, startBackgroundCall } from "./dispatch.js";
import { formatDuration } from "./rendering.js";
import { buildStartedText, describeModel, reportCall } from "./report.js";
import { renderBackgroundStart } from "./report-render.js";
import { type CallRecord, callRecord } from "./run-records.js";
import { getCall, getRun, listRuns, runsOf, type SubagentCall, type SubagentRun } from "./run-registry.js";
import type { BackgroundStartDetails, SubagentDetails, ThemeLike } from "./types.js";

const CONTROL_DESCRIPTION =
  "Manage subagents of this session. Actions: list — every subagent with id, status, model, and session file; steer — send a message to a running subagent, applied at its next turn boundary (RPC spawn mode only); stop — stop a running or queued subagent (subagent id) or all subagents of a call (call id); continue — send a new message to a subagent: a running one handles it after its current turn, a finished or stopped one resumes its session.";

const ACTIONS = ["list", "steer", "stop", "continue"] as const;
type ControlAction = (typeof ACTIONS)[number];

const ACTION_PARAM = StringEnum(ACTIONS, { description: "What to do: list, steer, stop, or continue." });
const ID_PARAM = Type.Optional(Type.String({ description: "Subagent id (steer, stop, continue) or call id (stop)." }));
const MESSAGE_PARAM = Type.Optional(Type.String({ description: "Message for the subagent (steer, continue)." }));

const ControlParams = Type.Object({
  action: ACTION_PARAM,
  id: ID_PARAM,
  message: MESSAGE_PARAM,
  model: Type.Optional(
    Type.String({
      description:
        "Optional model as provider/id for continue. Used only if allowed; the result shows the model actually used.",
    }),
  ),
});

/** The schema without `model` — registered while the agent model override is off. */
const ControlParamsNoModel = Type.Object({ action: ACTION_PARAM, id: ID_PARAM, message: MESSAGE_PARAM });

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
interface ControlDetails {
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

function listLine(run: SubagentRun): string {
  const parts = [`${run.id} ${run.agent}`, run.status, run.result?.model ?? run.model ?? "(pi default)"];
  const start = run.result?.startTime;
  if (run.started && start !== undefined) {
    const end = run.status === "running" ? Date.now() : (run.result?.endTime ?? Date.now());
    parts.push(formatDuration(end - start));
  }
  parts.push(`call ${run.callId}`, `session: ${run.sessionFile}`);
  return `- ${parts.join(" · ")}`;
}

function list(): ControlResult {
  const runs = listRuns();
  if (runs.length === 0) return ok("No subagents in this session.", NO_DETAILS);
  return ok(["Subagents in this session:", ...runs.map(listLine)].join("\n"), NO_DETAILS);
}

/** Look up the run an action targets, reporting a call id or an unknown id. */
function targetRun(id: string): SubagentRun | ControlResult {
  const run = getRun(id);
  if (run) return run;
  if (getCall(id)) return fail(`${id} is a call id; steer and continue need a subagent id.`);
  return fail(`Unknown id: ${id}. Use action list to see subagent and call ids.`);
}

function steer(run: SubagentRun, message: string): ControlResult {
  if (run.status !== "running" || !run.handle) return notRunning(run);
  if (run.handle.spawnMode === "json") {
    return fail(`Steering needs RPC spawn mode; subagent ${run.id} runs in JSON mode.`);
  }
  if (!run.handle.steer(message)) return notRunning(run);
  return ok(`Message sent to ${run.id}; it applies at the subagent's next turn boundary.`, NO_DETAILS);
}

/** Stop `runs` (all of one call). When that ends a background call, the call's report is returned
 *  inline instead of being sent as a follow-up (the agent asked for it; no extra turn). */
async function stopRuns(call: SubagentCall, runs: SubagentRun[]): Promise<string | undefined> {
  const stopping = new Set(runs.map((r) => r.id));
  for (const run of runs) {
    run.stopRequested = true;
    run.handle?.stop();
  }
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
    const active = runsOf(call).filter((r) => !isTerminal(r));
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
      if (action === "list") return list();
      if (!params.id) return fail(`Missing id for action ${action}.`);
      if (action === "stop") return stop(params.id);
      if (!params.message) return fail(`Missing message for action ${action}.`);
      const run = targetRun(params.id);
      if (!("agent" in run)) return run;
      if (action === "steer") return steer(run, params.message);
      return continueRun(run, params.message, params.model, signal, ctx, deps);
    },

    renderResult(result, _options, theme) {
      const details = result.details as ControlDetails | undefined;
      if (details?.background) return renderBackgroundStart(details.background, theme as ThemeLike);
      const container = new Container();
      const text = (result.content as Array<{ type: string; text?: string }>).find((p) => p.type === "text")?.text;
      container.addChild(new Text(text ?? "", 0, 0));
      return container;
    },
  };
}
