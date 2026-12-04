// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * Subagent settings schema, rendered via /subagent:settings command.
 */

import type { SettingsSchema } from "avtc-pi-settings-ui";
import { settingsFilePaths } from "avtc-pi-settings-ui";

export interface SubagentSettings {
  subagentTimeoutMs: number | null;
  inactivityTimeoutMs: number | null;
  subagentConcurrency: number | null; // null = Infinite
  maxSubagentDepth: number;
  spawnMode: "json" | "rpc"; // how subagent child processes run
  modelOverride: ModelOverrideMode; // whether / with what precedence the calling agent may choose a model
  backgroundSubagents: boolean; // root-session calls return immediately; reports arrive as follow-ups
}

/** Precedence of an agent-requested subagent model: ignored, below the user's `subagent-models`
 *  config, or above everything. */
export type ModelOverrideMode = "off" | "config-first" | "agent-first";

/** Env var name for cross-process settings propagation. */
export const SUBAGENT_SETTINGS_ENV_VAR = "PI_SETTINGS_SUBAGENT";

/** Full settings schema in avtc-pi-settings-ui format. */
// ── Preset pairs (label → value). Order is the array order, immune to JS integer-index
// key reordering that previously scrambled Concurrency display (6→"4").

const TIMEOUT_PRESETS = [
  ["Infinite", null],
  ["30m", 1_800_000],
  ["1h", 3_600_000],
  ["3h", 10_800_000],
] as const;

const INACTIVITY_PRESETS = [
  ["Infinite", null],
  ["10m", 600_000],
  ["30m", 1_800_000],
  ["1h", 3_600_000],
] as const;

const CONCURRENCY_PRESETS = [
  ["Infinite", null],
  ["2", 2],
  ["4", 4],
  ["6", 6],
  ["10", 10],
] as const;

// ── Schema ──────────────────────────────────────────────────────────────────

export const SUBAGENT_SCHEMA: SettingsSchema = {
  settings: [
    {
      id: "subagentTimeoutMs",
      label: "Subagent timeout",
      description: "Maximum time a subagent can run. Infinite = no limit.",
      type: "duration",
      min: 1,
      defaultValue: 10_800_000,
      presets: TIMEOUT_PRESETS,
    },
    {
      id: "inactivityTimeoutMs",
      label: "Inactivity timeout",
      description: "Timeout for subagent inactivity (no output). Infinite = no limit.",
      type: "duration",
      min: 1,
      defaultValue: 600_000,
      presets: INACTIVITY_PRESETS,
    },
    {
      id: "subagentConcurrency",
      label: "Concurrency",
      description: "Max parallel subagents. Infinite = no limit.",
      type: "number",
      min: 1,
      defaultValue: 6,
      presets: CONCURRENCY_PRESETS,
    },
    {
      id: "maxSubagentDepth",
      label: "Max nesting depth",
      description: "Maximum depth of nested subagent calls.",
      type: "number",
      // No min bound: a child process receives parent-1, and 0 is the sentinel that blocks
      // further nesting (process-runner guards on ≤0). Enforcing min:1 would reset a child's
      // 0 → default 3, breaking the recursion guard.
      defaultValue: 3,
      presets: [
        ["1", 1],
        ["2", 2],
        ["3", 3],
        ["5", 5],
      ],
    },
    {
      id: "spawnMode",
      label: "Spawn mode",
      description:
        "How subagent processes run. JSON starts a fresh process for each subagent; RPC keeps the process alive between turns.",
      type: "string",
      defaultValue: "rpc",
      presets: [
        ["JSON", "json"],
        ["RPC", "rpc"],
      ],
    },
    {
      id: "modelOverride",
      label: "Agent model override",
      description:
        "Whether the calling agent may choose a subagent's model. Off ignores the agent's choice; User config first lets subagent-models win over the agent; Agent first lets the agent's choice win over everything. The models it may choose come from agent-selectable-models in settings.json; without that key, pi's scoped models apply.",
      type: "string",
      defaultValue: "agent-first",
      presets: [
        ["Off", "off"],
        ["User config first", "config-first"],
        ["Agent first", "agent-first"],
      ],
    },
    {
      id: "backgroundSubagents",
      label: "Background subagents",
      description:
        "Run subagent calls from the main session in the background. Each call returns immediately and its report arrives as a follow-up message.",
      type: "boolean",
      defaultValue: true,
    },
  ],
  tabs: [
    {
      label: "Subagents",
      settingIds: [
        "subagentTimeoutMs",
        "inactivityTimeoutMs",
        "subagentConcurrency",
        "maxSubagentDepth",
        "spawnMode",
        "modelOverride",
        "backgroundSubagents",
      ],
    },
  ],
  ...settingsFilePaths("avtc-pi-subagent"),
};
