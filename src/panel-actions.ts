// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * What the subagents panel asks of the session on the user's behalf: continue a finished or
 * stopped subagent. A user-continued subagent runs as a background call whose report lands in the
 * chat (and the agent's context) without starting the agent's turn — the user is talking to the
 * subagent, not the agent.
 */

import { type DispatchEnv, isTerminal, planContinue, startBackgroundCall } from "./dispatch.js";
import { getRun, type SubagentRun } from "./run-registry.js";

/** Keep the model the run last used (the user does not pick one in the panel). */
const NO_MODEL_REQUEST: string | undefined = undefined;
const BACKGROUND = true;

export interface PanelActions {
  /** Continue a finished or stopped run with `message`: the new call's id, or why it failed. */
  continueRun(runId: string, message: string): { callId: string } | { error: string };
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
  };
}
