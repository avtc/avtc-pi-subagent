// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * Pi-subagent standalone extension entry point.
 *
 * Loaded by pi directly from package.json "pi" section.
 * Emits `pi-subagent:ready` event with add* API for host configuration.
 *
 * Merged from index.ts (tool registration) + extension.ts (settings,:ready event).
 * No circular dependencies - everything is in one file.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { Type } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import type { AgentConfig, AgentDiscoveryResult } from "./agents.js";
import {
  discoverAgents as _realDiscoverAgents,
  findNearestDotPiSubdir as _realFindNearestDotPiSubdir,
  _resetAgentsPaths,
  _resetUserAgentsDir,
  addAgentsPaths,
  isVisible,
} from "./agents.js";
import { detectIntegrationCollisions, formatCollisionMessage } from "./collision-detection.js";
import { getSubagentConcurrency } from "./concurrency.js";
import { type DispatchEnv, MAX_PARALLEL_TASKS, planCall, type ResolvedSubagentModel, runCall } from "./dispatch.js";
import {
  _resetForkGuardDeps,
  buildForkInstruction,
  createForkedTask,
  escapeXml,
  getForkAgentSuffix,
  REPORT_FILE_FORK_REGEX,
  registerForkToolGuard,
} from "./fork.js";
import { _modelResolvers, _promptTransformers } from "./hooks.js";
import { getParentPid, ParentWatchdog } from "./lifecycle.js";
import { log, NO_ERROR } from "./log.js";
import { type AllowedModels, checkRequestedModel, computeAllowedModels, modelRef } from "./model-allowlist.js";
import { type ModelResolverHook, resolveModelLayered } from "./model-resolution.js";
import {
  _resetFs,
  _resetSpawn,
  _setFs,
  _setSpawn,
  findAgentByName,
  getSubagentSessionFile,
  type RunSingleAgentOptions,
} from "./process-runner.js";
import {
  COLLAPSED_TOOL_COUNT_SINGLE,
  COLLAPSED_TOOL_COUNT_STEP,
  createDefaultProgress,
  createPlaceholderResult,
  createThrottle,
  extractChildrenFromResults,
  extractLastMessage,
  extractLastProseLines,
  findCompactingEvent,
  findToolEventByCallId,
  findToolEventByCallIdRecursive,
  getActiveNestedChild,
  isCodeFence,
  isTestCommand,
  MAX_RECENT_TOOLS,
  mergePlaceholderIntoChildren,
  pushToolEvent,
  resolveContextWindow,
  sanitizeMarkdownPreview,
} from "./progress-tracking.js";
import {
  extractLastMessageLine,
  extractToolArgsPreview,
  findLastToolEvent,
  formatDuration,
  formatTokens,
  formatUsageStats,
  getErrorLine,
  getTermWidth,
  renderAgentProgress,
  renderCallImpl,
  renderCompactAgentProgress,
  renderConfig,
  renderResultImpl,
  stripAnsi,
  stripControlChars,
  stripMarkdownInline,
  truncateTask,
  truncateThemedLine,
} from "./rendering.js";
import { _resetRunRegistry, sharedGate, sharedProcessRegistry } from "./run-registry.js";
import { _resetGetSubagentSettings, getSubagentSettings, initSubagentSettings } from "./settings-ui.js";
import {
  _resetSkillResolution,
  addSkillPaths,
  injectSkills,
  readAndStripFrontmatter,
  resolveSkillContent,
} from "./skill-resolution.js";
import {
  _resetSubagentConfig,
  invalidateSubagentConfig,
  loadSubagentConfig,
  loadSubagentModelConfig,
} from "./subagent-config.js";
import { _resetToolEnforcementState, enforceChildToolPolicy, hardStop } from "./tool-enforcement.js";
import { resolveToolPolicy } from "./tool-resolution.js";
import type { SingleResult, SubagentDetails, ThemeLike } from "./types.js";
import { isResultError } from "./types.js";

/** globalThis flag guarding one-time wiring of the extension entry. The package may be both bundled
 *  into the avtc-pi umbrella and installed standalone; this sentinel prevents double-wiring when
 *  the same process loads it twice. Reload-safe: it resets on session_shutdown (see the entry), so
 *  a /reload (which re-evaluates the module fresh but preserves globalThis) can re-wire. */
const WIRED_KEY = "__avtcPiSubagentWired";
type GlobalWithWired = typeof globalThis & { [WIRED_KEY]?: boolean };

/** Sentinel for buildDescription/refreshToolDescription's optional injected-discovery argument:
 *  pass this (not a bare `undefined`) at factory time when there is no discovery to inject (the
 *  function then discovers fresh). Named per the no-bare-literals convention. */
const NO_DISCOVERY_INJECTION: AgentDiscoveryResult | undefined = undefined;

/** planCall background flag for a call whose results are returned inline. */
const FOREGROUND = false;

/** Sentinel for buildDescription: no selectable-model list to announce. */
const NO_SELECTABLE_MODELS: AllowedModels = null;

/** Sentinel: no allowed-model snapshot taken yet (before the first refresh point). */
const NO_ALLOWED_MODELS_SNAPSHOT: { models: AllowedModels } | null = null;

// ── Injectable test hooks ──────────────────────────────────────────────────

/** Injectable discoverAgents — tests can override via _setDiscoverAgents */
let _discoverAgents: typeof _realDiscoverAgents = _realDiscoverAgents;

/** Per-cwd discovery cache. discoverAgents reads several directories (bundled + each
 *  integration path + project .pi/agents + user agents) on every call; the subagent tool calls
 *  it once per dispatch, so re-reading disk per dispatch is wasteful. Keyed by cwd (the
 *  overridable-cwd feature means ctx.cwd can differ from process.cwd()). Invalidated on
 *  session_start (where _agentsPaths is reset and :ready re-fires) and in the test reset hook. */
const _discoveryCache = new Map<string, AgentDiscoveryResult>();

function _cachedDiscover(cwd: string): AgentDiscoveryResult {
  const hit = _discoveryCache.get(cwd);
  if (hit) return hit;
  const result = _discoverAgents(cwd);
  _discoveryCache.set(cwd, result);
  return result;
}

/** @internal Invalidate the per-cwd discovery cache (session_start + test reset). */
export function _invalidateDiscoveryCache(): void {
  _discoveryCache.clear();
}
/** Injectable findNearestDotPiSubdir — tests can override via _setFindNearestDotPiSubdir */
let _findNearestDotPiSubdir: typeof _realFindNearestDotPiSubdir = _realFindNearestDotPiSubdir;

/** @internal Test hook to override discoverAgents */
export function _setDiscoverAgents(fn: typeof _realDiscoverAgents): void {
  _discoverAgents = fn;
  // A new discoverAgents function makes any cached result stale (the injection may return
  // different agents), so drop the cache whenever the seam is (re)installed.
  _invalidateDiscoveryCache();
}

export function _resetDiscoverAgents(): void {
  _discoverAgents = _realDiscoverAgents;
}

export function _setFindNearestDotPiSubdir(fn: typeof _realFindNearestDotPiSubdir): void {
  _findNearestDotPiSubdir = fn;
}

// Injectable subagent model-config loader (model projection from subagent-config) — tests override via _setLoadSubagentModelConfig
// so Phase 1/3 model resolution is deterministic and isolated from the developer's real
// ~/.pi/agent/settings.json (which may contain a live `avtc-pi-subagent` section).
let _loadSubagentModelConfig: typeof loadSubagentModelConfig = loadSubagentModelConfig;

/** @internal Test hook to override the subagent model-config loader (Phase 1/3 source). */
export function _setLoadSubagentModelConfig(fn: typeof loadSubagentModelConfig): void {
  _loadSubagentModelConfig = fn;
}

// Injectable FULL subagent-config loader (model projection + tool-policy + hidden/disabled
// agent globs) — tests override via _setLoadSubagentConfig so visibility-glob filtering is
// deterministic and isolated from the developer's real settings. In production this resolves
// to the cached loadSubagentConfig (cache HIT after first read — no repeated disk I/O across
// buildDescription / execute error paths).
let _loadSubagentConfig: typeof loadSubagentConfig = loadSubagentConfig;

/** @internal Test hook to override the full subagent-config loader (visibility globs source). */
export function _setLoadSubagentConfig(fn: typeof loadSubagentConfig): void {
  _loadSubagentConfig = fn;
}

/** Global settings directory (~/.pi/agent) — constant for the process lifetime. Hoisted to
 *  module scope so both the module-level visibility-glob loader and the factory's enforcement
 *  path share one source of truth. */
const globalSettingsDir = path.join(homedir(), ".pi", "agent");

// Re-export process runner test hooks
export { _resetFs, _setFs, _setSpawn };

// ── Tool parameter schema ──────────────────────────────────────────────────

const CALL_MODEL_DESCRIPTION =
  "Optional model as provider/id for every subagent in this call. Used only if allowed; otherwise the default model is used. The result shows the model actually used.";

const ITEM_MODEL_DESCRIPTION = "Optional model as provider/id for this subagent; overrides the call-level model.";

const TASK_ITEM_FIELDS = {
  agent: Type.String({ description: "Name of the agent to invoke" }),
  task: Type.String({ description: "Task to delegate to the agent" }),
  cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
};

const CHAIN_ITEM_FIELDS = {
  agent: Type.String({ description: "Name of the agent to invoke" }),
  task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
  cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
};

const ITEM_MODEL_FIELD = Type.Optional(Type.String({ description: ITEM_MODEL_DESCRIPTION }));

const TaskItem = Type.Object({ ...TASK_ITEM_FIELDS, model: ITEM_MODEL_FIELD });
const ChainItem = Type.Object({ ...CHAIN_ITEM_FIELDS, model: ITEM_MODEL_FIELD });

const SINGLE_AGENT_PARAM = Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" }));
const SINGLE_TASK_PARAM = Type.Optional(Type.String({ description: "Task to delegate (for single mode)" }));
const SINGLE_CWD_PARAM = Type.Optional(
  Type.String({ description: "Working directory for the agent process (single mode)" }),
);
const TASKS_OPTIONS = { description: "Array of {agent, task} for parallel execution" };
const CHAIN_OPTIONS = { description: "Array of {agent, task} for sequential execution" };

const SubagentParams = Type.Object({
  agent: SINGLE_AGENT_PARAM,
  task: SINGLE_TASK_PARAM,
  tasks: Type.Optional(Type.Array(TaskItem, TASKS_OPTIONS)),
  chain: Type.Optional(Type.Array(ChainItem, CHAIN_OPTIONS)),
  cwd: SINGLE_CWD_PARAM,
  model: Type.Optional(Type.String({ description: CALL_MODEL_DESCRIPTION })),
});

/** The same schema without any `model` field — registered while the agent model override is off,
 *  so the agent is not offered a parameter that would be ignored. */
const SubagentParamsNoModel = Type.Object({
  agent: SINGLE_AGENT_PARAM,
  task: SINGLE_TASK_PARAM,
  tasks: Type.Optional(Type.Array(Type.Object(TASK_ITEM_FIELDS), TASKS_OPTIONS)),
  chain: Type.Optional(Type.Array(Type.Object(CHAIN_ITEM_FIELDS), CHAIN_OPTIONS)),
  cwd: SINGLE_CWD_PARAM,
});

/** The parameter schema to register. The no-model schema is a strict subset of the full one (only
 *  optional fields removed), so execute's params type stays the full schema's. */
function subagentParamsFor(withModel: boolean): typeof SubagentParams {
  return withModel ? SubagentParams : (SubagentParamsNoModel as unknown as typeof SubagentParams);
}

// ── Internal helpers ───────────────────────────────────────────────────────

/** Best-effort error message from a failed result: errorMessage, then stderr, then output, then a placeholder.
 *  Sanitized at this consumption boundary (the single point where stderr becomes operator-visible): the
 *  raw stderr pipe accumulates unsanitized during the run and is only surfaced here for error results.
 *  Per-line sanitization preserves multi-line log structure (newlines) while stripping control chars
 *  (ANSI/OSC/C0) within each line. Doing it here (vs per-chunk at ingestion) also closes the
 *  ANSI-split-across-chunk gap, since the full stderr is assembled by completion. */
function resultErrorMessage(result: SingleResult): string {
  const raw = result.errorMessage || result.stderr || result.output || "(no output)";
  // Per-line sanitization preserves multi-line log structure (newlines) while stripping control
  // chars (ANSI/OSC/C0) within each line. For single-line input split/map/join is equivalent to a
  // plain stripControlChars, so no separate branch is needed.
  return raw
    .split("\n")
    .map((l) => stripControlChars(l))
    .join("\n");
}

/** Max characters of a crash reason surfaced in the parallel summary's FAILED annotation.
 *  Keeps a multi-line stderr stack trace (the usual crash payload) from swamping the summary
 *  the first lines carry the actionable signal (the thrown Error + top stack frame). */
const PARALLEL_FAILED_REASON_MAX = 500;

/** Concise failure reason for the parallel summary's `FAILED: …` annotation.
 *  Unlike {@link resultErrorMessage} (full, multi-line, includes output), this returns a
 *  sanitized, length-capped reason from `errorMessage` falling back to `stderr` ONLY — never
 *  `output`, which is already rendered as the task body. This closes the silent-failure gap where
 *  a crashed subagent (non-zero exit, empty `errorMessage`, stack trace in `stderr`) rendered as
 *  a bare `FAILED` with no explanation in the parallel summary. */
function parallelFailedReason(result: SingleResult): string {
  const raw = result.errorMessage || result.stderr || "";
  if (!raw.trim()) return "";
  const sanitized = raw
    .split("\n")
    .map((l) => stripControlChars(l))
    .join("\n")
    .trim();
  return sanitized.length > PARALLEL_FAILED_REASON_MAX
    ? `${sanitized.slice(0, PARALLEL_FAILED_REASON_MAX)}…`
    : sanitized;
}

/** Build the parallel-mode summary text + details from a results array. Shared by the new+parallel and parallel-only execution paths. */
function buildParallelSummary(
  results: SingleResult[],
  makeDetails: (mode: "single" | "parallel" | "chain") => (results: SingleResult[]) => SubagentDetails,
): {
  content: Array<{ type: "text"; text: string }>;
  details: SubagentDetails;
} {
  const successCount = results.filter((r) => r.exitCode === 0).length;
  const summaries = results.map((r, i) => {
    const output = r.output || "";
    const status = r.exitCode === 0 ? "completed" : "failed";
    const body = output || "(no output)";
    // Surface the failure reason (errorMessage ‖ stderr) so a crashed subagent — non-zero exit
    // with an empty errorMessage and its stack trace in stderr — is not rendered as a bare
    // `FAILED`. Falls back to stderr (sanitized + capped) via parallelFailedReason.
    const failedReason = status === "failed" ? parallelFailedReason(r) : "";
    return `=== Task ${i + 1}: ${r.agent} ===\n${failedReason ? `FAILED: ${failedReason}\n` : status === "failed" ? "FAILED\n" : ""}${body}`;
  });
  return {
    content: [
      {
        type: "text",
        text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n")}`,
      },
    ],
    details: makeDetails("parallel")(results),
  };
}

// ---------------------------------------------------------------------------
// Hook arrays вЂ” imported from hooks.ts (shared with index.ts)
// ---------------------------------------------------------------------------

// Re-exported for convenience
export { _modelResolvers, _promptTransformers } from "./hooks.js";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

// The /subagent:settings command + modal are registered in settings-ui.ts (a non-cyclic
// module) so that every consumer — including process-runner.ts, which this module imports —
// reads through the same accessor without a circular dependency.
export { getSubagentSettings } from "./settings-ui.js";

// ---------------------------------------------------------------------------
// Extension API
// ---------------------------------------------------------------------------

/** API object exposed to host extensions via pi.events. */
export interface PiSubagentApi {
  addPromptTransformer(
    fn: (
      systemPrompt: string,
      context: {
        agentName: string;
        task?: string;
        isFork: boolean;
      },
    ) => string | Promise<string>,
  ): void;
  addModelResolver(fn: ModelResolverHook): void;
  addSkillPaths(paths: string[]): void;
  addAgentsPaths(paths: string[], extensionName: string): void;
}

/** globalThis survives module re-import during /reload. */
const _gt = globalThis as {
  __piSubagentExtState?: {
    cachedApi: PiSubagentApi | null;
    unsubs: Array<() => void>;
  };
};

_gt.__piSubagentExtState = _gt.__piSubagentExtState ?? {
  cachedApi: null,
  unsubs: [],
};
const _state = _gt.__piSubagentExtState;

/** Reset module state вЂ” called on test cleanup. */
export function _resetExtensionState(): void {
  for (const unsub of _state.unsubs) unsub();
  _state.unsubs.length = 0;
  _state.cachedApi = null;
  _promptTransformers.length = 0;
  _modelResolvers.length = 0;
}

/** Register an event handler on pi, returning an unsubscribe function. */
function safeOn(pi: ExtensionAPI, event: string, handler: (...args: unknown[]) => Promise<void> | void): () => void {
  const unsub = (pi.on as (event: string, handler: (...args: unknown[]) => unknown) => (() => void) | undefined)(
    event,
    handler,
  );
  return typeof unsub === "function" ? unsub : () => {};
}

/**
 * Agents the model is allowed to SEE in listings: everyone except those opted out via
 * `hide-from-agents-list: true` OR matched by a config-driven `hidden-agents` glob OR a
 * `disabled-agents` glob (disabled implies hidden). Hidden agents stay routable at runtime
 * (except disabled — those are spawn-rejected at dispatch) — they are only omitted from
 * model-facing lists (description + error responses).
 */
function visibleAgents(agents: AgentConfig[], hiddenGlobs: string[], disabledGlobs: string[]): AgentConfig[] {
  return agents.filter((a) => isVisible(a, hiddenGlobs, disabledGlobs));
}

/** Read the merged global+project visibility globs from the cached full subagent config.
 *  Cache HIT after first read — no repeated disk I/O across the description build and execute
 *  error paths. Returns empty arrays when no config / no keys (the common case). */
function loadVisibilityGlobs(): { hidden: string[]; disabled: string[] } {
  const { config } = _loadSubagentConfig(globalSettingsDir, process.cwd());
  return { hidden: config["hidden-agents"] ?? [], disabled: config["disabled-agents"] ?? [] };
}

/** Max length of an inlined agent description before truncation (bounds the line size). */
const AGENT_DESC_MAX = 60;

/**
 * Render the visible agents as a comma-joined `name (description)` list for the
 * model-facing announcements (tool description + error responses). The frontmatter
 * `description` disambiguates agents whose names alone are unclear (e.g. worker vs
 * implementer, general-reviewer vs quality-reviewer). Descriptions are truncated at
 * a word boundary to keep the line bounded.
 */
function formatVisibleAgentList(agents: AgentConfig[], hiddenGlobs: string[], disabledGlobs: string[]): string {
  const visible = visibleAgents(agents, hiddenGlobs, disabledGlobs);
  if (visible.length === 0) return "none";
  return visible
    .map((a) => {
      const desc = a.description?.trim();
      if (!desc) return a.name;
      if (desc.length <= AGENT_DESC_MAX) return `${a.name} (${desc})`;
      // Truncate at the last word boundary within the limit.
      const slice = desc.slice(0, AGENT_DESC_MAX);
      const cut = slice.lastIndexOf(" ");
      const head = cut > 0 ? slice.slice(0, cut) : slice;
      return `${a.name} (${head}…)`;
    })
    .join(", ");
}

/** Context fields the model-allowlist helpers read (a subset of the tool / event context). */
interface ModelContext {
  modelRegistry?: { getAvailable(): ReadonlyArray<{ provider: string; id: string }> };
  scopedModels?: ReadonlyArray<{ model: { provider: string; id: string } }>;
}

/** `provider/id` refs of the models with configured auth (empty when no registry is available). */
function availableModelRefs(ctx: ModelContext): string[] {
  return ctx.modelRegistry ? ctx.modelRegistry.getAvailable().map(modelRef) : [];
}

/** The allowed-model set for this session: the `agent-selectable-models` config key, else pi's
 *  scoped `enabledModels`, else no list. */
function allowedModelsFor(ctx: ModelContext, availableRefs: readonly string[]): AllowedModels {
  const patterns = _loadSubagentModelConfig(globalSettingsDir, process.cwd())["agent-selectable-models"];
  const scopedRefs = (ctx.scopedModels ?? []).map((s) => modelRef(s.model));
  return computeAllowedModels(patterns, scopedRefs, availableRefs);
}

export default function subagentExtension(pi: ExtensionAPI): void {
  // Reload-safe idempotency guard: once wired, subsequent invocations no-op. This lets the
  // package coexist when both bundled into the avtc-pi umbrella and installed standalone.
  // The flag resets on session_shutdown (end of this function) so a /reload — which re-evaluates
  // the module fresh but preserves globalThis — can re-wire instead of short-circuiting to dead.
  const g = globalThis as GlobalWithWired;
  if (g[WIRED_KEY]) return;
  g[WIRED_KEY] = true;

  // Clean up previous listeners on reload
  for (const unsub of _state.unsubs) unsub();
  _state.unsubs.length = 0;

  // Initialize settings: register the /subagent:settings command + modal and load settings
  // (load happens at registration + every session_start, handled inside registerSettingsCommand).
  initSubagentSettings(pi);

  // Global dir for the `avtc-pi-subagent` section of settings.json (model overrides).
  // globalSettingsDir (~/.pi/agent) is defined at module scope — shared by the visibility-glob
  // loader and the child-enforcement path. The model `avtc-pi-subagent` section lives in the regular
  // settings.json (NOT the avtc-pi-settings-ui schema path avtc-pi-subagent-settings.json, which holds
  // the operational presets).

  // Register fork tool guard (restricts tools in forked sessions)
  registerForkToolGuard(pi);

  // Shared on globalThis so runs that outlive a /reload keep their concurrency slot and stay in
  // the process-exit cleanup set (which terminates any still-running subagent child).
  const registry = sharedProcessRegistry();
  const gate = sharedGate(getSubagentConcurrency);

  // Parent PID watchdog: self-terminate if parent dies (prevents orphaned subagents)
  const parentPid = getParentPid();
  const watchdog = parentPid ? new ParentWatchdog(parentPid, (msg) => log.info(msg)) : null;
  watchdog?.start();

  /**
   * Build the tool description listing all currently-discoverable agents.
   *
   * The description is a static string captured at registerTool time. The tool
   * is registered in the factory (so it exists immediately, seeing bundled +
   * user + project agents) and re-registered in session_start AFTER
   * `pi-subagent:ready` has fired — by then other extensions have called
   * addAgentsPaths, so the refreshed description includes integration agents.
   * pi.registerTool keys tools by name in a Map, so re-registering updates
   * the description in place and calls refreshTools.
   */
  const buildDescription = (injected: AgentDiscoveryResult | undefined, selectableModels: AllowedModels): string => {
    const discovery = injected ?? _cachedDiscover(process.cwd());
    const { hidden, disabled } = loadVisibilityGlobs();
    const list = formatVisibleAgentList(discovery.agents, hidden, disabled);
    // Always note that additional agents may appear at runtime (e.g. integration
    // paths, fork subagents). The note is unconditional — featyard or the
    // user can spawn *-fork agents dynamically, and other extensions can call
    // addAgentsPaths after tool registration.
    const runtimeNote = "Other agents may be available at runtime — use them when instructed.";
    const parts = [
      "Delegate tasks to specialized subagents with isolated context.",
      "Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
      `Available agents: ${list}.`,
      runtimeNote,
    ];
    if (selectableModels && selectableModels.length > 0) {
      parts.push(`Models you may pass in \`model\`: ${selectableModels.join(", ")}.`);
    }
    return parts.join(" ");
  };

  /** The allowed-model set frozen at the last refresh point (session start / compaction), so the
   *  models listed in the description and the ones accepted at dispatch never disagree. `null`
   *  until the first refresh (dispatch then computes it from its own context). */
  let allowedModelsSnapshot: { models: AllowedModels } | null = NO_ALLOWED_MODELS_SNAPSHOT;

  const subagentTool: ToolDefinition<typeof SubagentParams, SubagentDetails> = {
    name: "subagent",
    label: "Subagent",
    description: buildDescription(NO_DISCOVERY_INJECTION, NO_SELECTABLE_MODELS),
    parameters: SubagentParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const discovery: AgentDiscoveryResult = _cachedDiscover(ctx.cwd);
      const agents = discovery.agents;

      // Load merged visibility globs ONCE per dispatch (cache HIT — no disk re-read). Used by
      // the error-response listings AND threaded into runSingleAgent (disabled = spawn-rejected,
      // hidden = unknown-agent list excludes them).
      const { hidden: hiddenGlobs, disabled: disabledGlobs } = loadVisibilityGlobs();

      const runId = randomUUID().slice(0, 8);

      // Capture parent session model for fork fallback
      const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;

      /** Build the RunSingleAgentOptions shared by all three dispatch modes. The per-site fields
       *  (resolved model + provenance, fork session file, context window) vary; the rest (parent
       *  model, the shared prompt-transformer pipeline, and the config-driven visibility globs
       *  threaded so disabled agents are spawn-rejected and hidden agents stay out of error
       *  listings) is common, so it lives here once. */
      const buildRunOptions = (
        resolved: ResolvedSubagentModel,
        forkSessionFile: string | undefined,
        sessionFile: string,
      ): RunSingleAgentOptions => ({
        modelOverride: resolved.model,
        modelIgnored: resolved.ignored,
        forkSessionFile,
        sessionFile,
        parentModel,
        contextWindow: resolveContextWindow(resolved.model, ctx.modelRegistry),
        transformPrompt: async (sp, transformCtx) => {
          let result = sp;
          for (const fn of _promptTransformers) result = await fn(result, transformCtx);
          return result;
        },
        disabledAgentGlobs: disabledGlobs,
        hiddenAgentGlobs: hiddenGlobs,
      });

      const makeDetails =
        (mode: "single" | "parallel" | "chain") =>
        (results: SingleResult[]): SubagentDetails => ({
          mode,
          projectAgentsDir: discovery.projectAgentsDir,
          results,
        });

      // --- Fork session file resolution ---
      // Uses PI_SUBAGENT_FORK_MODE env var set by orchestrator.
      const resolveForkSessionFile = async (
        agentName: string,
        runId: string,
        step: number | undefined,
      ): Promise<string | undefined> => {
        // After fork-name unification (Phase 3), the -fork suffix is the single
        // source of fork-ness across all modes: every dispatch site (chain,
        // single, parallel) applies applyForkSuffix in fork mode, and new+fork
        // creates the -fork variant via duplication. So needsFork is name-based
        // only — explicit -fork agent names and fork-mode-suffixed names alike
        // end in -fork here. Base agents (no suffix) run fresh (no fork session).
        const forkSuffix = getForkAgentSuffix();
        const needsFork = agentName.endsWith(forkSuffix);

        if (!needsFork) return undefined;

        const sessionManager = ctx.sessionManager;
        if (!sessionManager) {
          throw new Error("Fork requested but sessionManager unavailable — cannot create branched session");
        }

        const parentSessionFile = sessionManager.getSessionFile();
        const leafId = sessionManager.getLeafId?.();
        if (!parentSessionFile || !leafId) {
          throw new Error("Fork requested but session file or leaf ID unavailable — cannot create branched session");
        }

        const MutableSM = sessionManager.constructor as typeof sessionManager.constructor & {
          open(filePath: string): { createBranchedSession(leaf: string): string | undefined };
        };
        const mutableSession = MutableSM.open(parentSessionFile);
        const branchedSession = mutableSession.createBranchedSession(leafId);
        if (!branchedSession) {
          throw new Error("createBranchedSession returned undefined — cannot create branched session");
        }

        // Move the branched session to subagent-sessions to avoid polluting the parent session directory.
        // Use the base name (strip -fork) so a plan-reviewer-fork agent yields plan-reviewer_fork,
        // not plan-reviewer-fork_fork (cosmetic double suffix). needsFork (the early-return guard
        // above) already proved agentName ends with the fork suffix, so this slice is always valid.
        const baseName = agentName.slice(0, -forkSuffix.length);
        const targetSessionFile = getSubagentSessionFile(ctx.cwd, runId, `${baseName}_fork`, step);
        fs.mkdirSync(path.dirname(targetSessionFile), { recursive: true });
        try {
          fs.copyFileSync(branchedSession, targetSessionFile);
          fs.unlinkSync(branchedSession);
        } catch (err) {
          log.warn(`Failed to move fork session: ${err instanceof Error ? err.message : err}`);
          return branchedSession;
        }
        return targetSessionFile;
      };

      // --- Resolve subagent settings from hook when env var absent ---
      // Settings propagation: subagent owns its own settings,
      // serialized to PI_SETTINGS_SUBAGENT env var by loadSettingsIntoMemory.
      // No host-provided getSettings hook needed.

      // --- Model resolution ---
      // The precedence ordering per override mode lives in resolveModelLayered (directly
      // unit-tested); this closure supplies the live config (re-read per call so session_start
      // invalidation takes effect), the hook array, the override mode, and the allowed-model
      // check, then applies the agent frontmatter / parent-model fallback so the result is the
      // model the subagent actually runs with (reported back to the calling agent).
      const modelOverrideMode = getSubagentSettings().modelOverride;
      const availableRefs = availableModelRefs(ctx);
      const allowedModels = allowedModelsSnapshot ? allowedModelsSnapshot.models : allowedModelsFor(ctx, availableRefs);
      const checkRequested = (requested: string) => checkRequestedModel(requested, allowedModels, availableRefs);
      const resolveModelForAgent = (agentName: string, requested: string | undefined): ResolvedSubagentModel => {
        const modelConfig = _loadSubagentModelConfig(globalSettingsDir, process.cwd());
        const layered = resolveModelLayered(
          agentName,
          requested,
          modelConfig,
          _modelResolvers,
          modelOverrideMode,
          checkRequested,
        );
        const frontmatterModel = findAgentByName(agents, agentName)?.agent.model;
        return { model: layered.model ?? frontmatterModel ?? parentModel, ignored: layered.ignored };
      };

      const env: DispatchEnv = {
        cwd: ctx.cwd,
        agents,
        runId,
        projectAgentsDir: discovery.projectAgentsDir,
        processes: registry,
        gate,
        resolveModel: resolveModelForAgent,
        resolveForkSessionFile: (agentName, step) => resolveForkSessionFile(agentName, runId, step),
        runOptions: buildRunOptions,
      };

      const outcome = await planCall(params, env, FOREGROUND);
      if (outcome.kind === "invalid-mode") {
        const available = formatVisibleAgentList(agents, hiddenGlobs, disabledGlobs);
        return {
          content: [
            {
              type: "text",
              text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
            },
          ],
          details: makeDetails("single")([]),
        };
      }
      if (outcome.kind === "too-many") {
        return {
          content: [
            {
              type: "text",
              text: `Too many parallel tasks (${outcome.count}). Max is ${MAX_PARALLEL_TASKS}.`,
            },
          ],
          details: makeDetails("parallel")([]),
        };
      }

      const { plan } = outcome;
      const results = await runCall(plan, env, signal, onUpdate);

      if (plan.call.mode === "chain") {
        const last = results[results.length - 1];
        if (isResultError(last)) {
          return {
            content: [
              {
                type: "text",
                text: `Chain stopped at step ${results.length} (${last.agent}): ${resultErrorMessage(last)}`,
              },
            ],
            details: makeDetails("chain")(results),
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: last.output || "(no output)" }],
          details: makeDetails("chain")(results),
        };
      }

      if (plan.call.mode === "parallel") return buildParallelSummary(results, makeDetails);

      const result = results[0];
      const stableDetails = {
        ...makeDetails("single")([result]),
        status: isResultError(result) ? ("failed" as const) : ("completed" as const),
        agent: result.agent,
        task: result.task,
        result: result.output || "",
        filesChanged: result.filesChanged,
        testsRan: result.testsRan,
      };
      if (isResultError(result)) {
        return {
          content: [{ type: "text", text: `Agent ${result.stopReason || "failed"}: ${resultErrorMessage(result)}` }],
          details: stableDetails,
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: result.output || "(no output)" }],
        details: stableDetails,
      };
    },

    renderCall(args, theme, _context) {
      return renderCallImpl(
        args as Parameters<typeof renderCallImpl>[0],
        theme as ThemeLike,
        _context as Parameters<typeof renderCallImpl>[2],
      );
    },

    renderResult(result, { expanded }, theme) {
      const details = result.details as SubagentDetails | undefined;
      if (!details || details.results.length === 0) {
        const container = new Container();
        // Inline getLastTextContent: find last text content in result.content array
        const lastText =
          (result.content as Array<{ type: string; text?: string }> | undefined)
            ?.filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
            .reduce<string>((_, p) => p.text, "") || "(no output)";
        container.addChild(new Text(lastText, 0, 0));
        return container;
      }
      return renderResultImpl(result as Parameters<typeof renderResultImpl>[0], expanded, theme as ThemeLike);
    },
  };

  // Register at factory time (tool exists immediately; description sees
  // bundled + user + project agents).
  pi.registerTool(subagentTool);

  // Re-register at the refresh points (session_start, after :ready so integration agents are
  // listed; and session_compact) — the only moments the description and schema may change, so
  // the prompt prefix stays byte-stable in between (settings edits mid-session change runtime
  // behavior immediately but reach the description only here). Idempotent: re-registers only
  // when the description or the schema variant actually changed.
  const refreshTool = (injected: AgentDiscoveryResult | undefined, ctx: ModelContext): void => {
    const withModel = getSubagentSettings().modelOverride !== "off";
    const models = allowedModelsFor(ctx, availableModelRefs(ctx));
    allowedModelsSnapshot = { models };
    const description = buildDescription(injected, withModel ? models : NO_SELECTABLE_MODELS);
    const parameters = subagentParamsFor(withModel);
    if (description === subagentTool.description && parameters === subagentTool.parameters) return;
    subagentTool.description = description;
    subagentTool.parameters = parameters;
    pi.registerTool(subagentTool);
  };

  // Build the API object with add* methods
  const api: PiSubagentApi = {
    addPromptTransformer(fn): void {
      _promptTransformers.push(fn);
    },
    addModelResolver(fn): void {
      _modelResolvers.push(fn);
    },
    addSkillPaths(paths: string[]): void {
      addSkillPaths(paths);
    },
    addAgentsPaths(paths: string[], extensionName: string): void {
      addAgentsPaths(paths, extensionName);
    },
  };

  // Cache API for reload survival
  _state.cachedApi = api;

  // /subagent:settings command + modal are registered by initSubagentSettings (called at the
  // top of this activate function).

  // Always defer:ready to session_start вЂ” ensures all consumers have registered listeners.
  // Clear hook arrays unconditionally (no-op on first load, clears stale hooks on reload).
  _state.unsubs.push(
    safeOn(pi, "session_start", (_event, ctx) => {
      _promptTransformers.length = 0;
      _modelResolvers.length = 0;
      invalidateSubagentConfig();
      _resetSkillResolution();
      _resetAgentsPaths();
      // Invalidate the per-cwd discovery cache: _agentsPaths was just reset and :ready is
      // about to re-fire (re-populating integration paths), so any cached discovery is stale.
      _invalidateDiscoveryCache();
      pi.events.emit("pi-subagent:ready", api);
      // Compute discovery ONCE (after :ready emit, which synchronously populates integration
      // agent paths) and share it across the description refresh, collision detection, and
      // child enforcement — avoids 3 separate discoverAgents/disk reads. Goes through the
      // cache so dispatches within this session reuse it without re-reading disk.
      const discovery = _cachedDiscover(process.cwd());
      // Refresh the tool description now that other extensions have registered
      // their agents via the:ready API (addAgentsPaths runs synchronously in
      // the:ready listeners, so _agentsPaths is populated by the time emit
      // returns). Must run AFTER emit.
      refreshTool(discovery, (ctx ?? {}) as ModelContext);
      // Extension-provided name-collision hard-stop (top-level: not gated on CHILD_AGENT). Detects
      // agent names defined by ≥2 distinct extensions with no user/project override.
      // stderr is required — without it pi would exit during startup with the cause only in the
      // log file (near-silent crash). process.exit directly (NO throw before exit — the runner
      // swallows session_start throws, making the exit unreachable).
      const collisions = detectIntegrationCollisions(discovery);
      if (collisions.length > 0) {
        hardStop(formatCollisionMessage(collisions), NO_ERROR);
      }
      // Child-side tool-policy enforcement (gated on PI_SUBAGENT_CHILD_AGENT inside the
      // function — the top-level interactive session is never self-restricted). Pass this
      // module's injected loader so there is ONE config-loader seam in the process.
      enforceChildToolPolicy(pi, discovery, globalSettingsDir, _loadSubagentConfig, resolveToolPolicy);
    }),
  );

  // Compaction already invalidates the prompt cache, so it is a free refresh point for the
  // description (agent list + selectable models) and the schema variant.
  _state.unsubs.push(
    safeOn(pi, "session_compact", (_event, ctx) => {
      refreshTool(NO_DISCOVERY_INJECTION, (ctx ?? {}) as ModelContext);
    }),
  );

  // Clean up on session shutdown
  _state.unsubs.push(
    safeOn(pi, "session_shutdown", () => {
      watchdog?.stop();
      _state.cachedApi = null;
    }),
  );

  // Reload-safe reset: clear the one-time wiring flag so the next session (and a /reload, which
  // re-evaluates this module fresh against a new Extension but preserves globalThis) can re-wire.
  // pi accumulates session_shutdown handlers, so registering this never shadows the cleanup above.
  pi.on("session_shutdown", () => {
    g[WIRED_KEY] = false;
  });
}

export const __internal = {
  // From agents
  discoverAgents: _realDiscoverAgents,
  findNearestDotPiSubdir: _realFindNearestDotPiSubdir,
  // From fork
  createForkedTask,
  REPORT_FILE_FORK_REGEX,
  escapeXml,
  buildForkInstruction,
  // From process-runner
  getSubagentSessionFile,
  // From progress-tracking
  createDefaultProgress,
  createPlaceholderResult,
  extractToolArgsPreview,
  extractLastMessage,
  pushToolEvent,
  findToolEventByCallId,
  findToolEventByCallIdRecursive,
  getActiveNestedChild,
  mergePlaceholderIntoChildren,
  findCompactingEvent,
  extractChildrenFromResults,
  createThrottle,
  isTestCommand,
  resolveContextWindow,
  // From rendering
  renderAgentProgress,
  renderCallImpl,
  renderResultImpl,
  formatTokens,
  formatDuration,
  formatUsageStats,
  truncateTask,
  extractLastProseLines,
  sanitizeMarkdownPreview,
  isCodeFence,
  // Compact mode exports
  renderConfig,
  renderCompactAgentProgress,
  findLastToolEvent,
  extractLastMessageLine,
  stripMarkdownInline,
  truncateThemedLine,
  stripAnsi,
  stripControlChars,
  getErrorLine,
  getTermWidth,
  MAX_RECENT_TOOLS,
  COLLAPSED_TOOL_COUNT_SINGLE,
  COLLAPSED_TOOL_COUNT_STEP,
  // Error-result helpers (sanitized at the consumption boundary)
  isResultError,
  resultErrorMessage,
  parallelFailedReason,
  // From skill-resolution
  resolveSkillContent,
  readAndStripFrontmatter,
  injectSkills,
};

/**
 * Reset all module-level test hooks to their defaults.
 * Call in afterEach to prevent state leaking between tests.
 */
export function _resetAllTestHooks(): void {
  _resetGetSubagentSettings();
  _discoverAgents = _realDiscoverAgents;
  _findNearestDotPiSubdir = _realFindNearestDotPiSubdir;
  _loadSubagentModelConfig = loadSubagentModelConfig;
  _loadSubagentConfig = loadSubagentConfig;
  // Clear the real loader's own module-level config cache (_config/_configLoaded)
  // so a stale cached config from a prior test can't leak into the next.
  _resetSubagentConfig();
  _resetFs();
  _resetSpawn();
  _resetSkillResolution();
  _resetAgentsPaths();
  _resetUserAgentsDir();
  _invalidateDiscoveryCache();
  // Reset tool-enforcement + fork-guard module state (the validated-policy stash the fork
  // guard reads at first tool_call, and the fork-guard dep seam). Without these, a test that
  // drives session_start indirectly leaves _validatedPolicy stale for the next test.
  _resetToolEnforcementState();
  _resetForkGuardDeps();
  _resetRunRegistry();
  // Reset hook arrays
  _promptTransformers.length = 0;
  _modelResolvers.length = 0;
}
