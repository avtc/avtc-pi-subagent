// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * What the subagents panel asks of the session on the user's behalf: continue a finished or
 * stopped subagent, and forward a subagent's last message to the agent. A user-continued subagent
 * runs as a background call whose report lands in the chat (and the agent's context) without
 * starting the agent's turn — the user is talking to the subagent, not the agent. A forwarded
 * report does start the agent's turn: handing the result over is the point.
 */

import { type DispatchEnv, planContinue, startBackgroundCall } from "./dispatch.js";
import { buildForwardedDetails, buildForwardedReport, lastMessage } from "./report.js";
import { callRecord } from "./run-records.js";
import { deliverReport, getCall, getRun, isTerminal, type SubagentRun } from "./run-registry.js";

/** Keep the model the run last used (the user does not pick one in the panel). */
const NO_MODEL_REQUEST: string | undefined = undefined;
const BACKGROUND = true;

export interface PanelActions {
  /** Continue a finished or stopped run with `message`: the new call's id, or why it failed. */
  continueRun(runId: string, message: string): { callId: string } | { error: string };
  /** Send the run's last message to the agent as a report (starts its turn); why it failed, if it did. */
  forwardReport(runId: string): { error: string } | undefined;
}

/** Whether `run` can be continued from the panel (it ran and is not running now). */
export function canContinue(run: SubagentRun): boolean {
  return run.started && isTerminal(run);
}

export function createPanelActions(dispatchEnv: () => DispatchEnv): PanelActions {
  return {
    continueRun(runId, message) {
      const run = getRun(runId);
      if (!run) return { error: "unknown id" };
      if (!canContinue(run)) return { error: run.status };
      const env = dispatchEnv();
      const plan = planContinue(run, message, NO_MODEL_REQUEST, env, BACKGROUND);
      plan.call.triggerTurn = false;
      startBackgroundCall(plan, env);
      return { callId: plan.call.id };
    },
    forwardReport(runId) {
      const run = getRun(runId);
      if (!run) return { error: "unknown id" };
      if (!canContinue(run)) return { error: run.status };
      const text = buildForwardedReport(run);
      run.deliveredAnswer = lastMessage(run);
      const call = getCall(run.callId);
      const details = { ...buildForwardedDetails(run), ...(call ? { call: callRecord(call) } : {}) };
      deliverReport({ text, details, triggerTurn: true });
      return undefined;
    },
  };
}
