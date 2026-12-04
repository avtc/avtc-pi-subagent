// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * Prove the subagent tool description is refreshed in `session_start` to include
 * integration agents registered by OTHER extensions via the `pi-subagent:ready`
 * API (addAgentsPaths).
 *
 * Why this matters: `ToolDefinition.description` is a static string captured at
 * registerTool() time. The factory runs BEFORE session_start, so at factory time
 * `_agentsPaths` is empty and integration agents are invisible. The extension
 * re-registers the tool in session_start (after emitting `:ready`) so the
 * description the LLM sees includes agents other extensions contributed.
 *
 * See extension.ts: `buildDescription()`, `refreshToolDescription()`, and the
 * session_start handler that calls it after `pi.events.emit("pi-subagent:ready")`.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAgentsPaths, addAgentsPaths } from "../src/agents.js";
import subagentExtension, { _resetAllTestHooks, _setLoadSubagentModelConfig } from "../src/extension.js";
import { injectEmptyModelConfig, setTestSettings } from "./test-helpers.js";

describe("tool description refreshed in session_start includes integration agents", () => {
  let tempDir: string;

  beforeEach(() => {
    _resetAllTestHooks();
    _resetAgentsPaths();
    setTestSettings(null);
    injectEmptyModelConfig();
    tempDir = mkdtempSync(join(tmpdir(), "pi-subagent-desc-"));
  });

  afterEach(() => {
    _resetAllTestHooks();
    _resetAgentsPaths();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * Register the real extension against an EventEmitter-backed `pi.on` (so the
   * session_start handler is captured and can be fired) and a REAL `pi.events`
   * (so `pi-subagent:ready` listeners actually run when emit is called). Every
   * registerTool() call is recorded so the description can be inspected at each
   * registration point.
   *
   * `onReady` is invoked from a `:ready` listener — it simulates another
   * extension calling addAgentsPaths([...]) to contribute an agent directory.
   */
  const registerExtension = (onReady: () => void): { registrations: ToolDefinition[]; emitter: EventEmitter } => {
    const emitter = new EventEmitter();
    const events = new EventEmitter();
    const registrations: ToolDefinition[] = [];

    // Simulate another extension subscribing to :ready in its own factory.
    events.on("pi-subagent:ready", () => onReady());

    subagentExtension({
      on: ((event: string, handler: (...args: unknown[]) => unknown) => {
        emitter.on(event, handler);
        return () => emitter.off(event, handler);
      }) as ExtensionAPI["on"],
      events: {
        on: ((channel: string, handler: (data: unknown) => void) => {
          events.on(channel, handler);
          return () => events.off(channel, handler);
        }) as ExtensionAPI["events"]["on"],
        emit: ((channel: string, data: unknown) => events.emit(channel, data)) as ExtensionAPI["events"]["emit"],
      },
      registerTool: (tool: ToolDefinition) => {
        if (tool.name === "subagent") registrations.push(tool);
      },
      registerCommand: vi.fn(),
      registerMessageRenderer: vi.fn(),
      registerShortcut: vi.fn(),
      sendMessage: vi.fn(),
      appendEntry: vi.fn(),
      getSessionName: vi.fn(() => "desc-refresh-session"),
    } as unknown as ExtensionAPI);

    return { registrations, emitter };
  };

  const writeIntegrationAgent = (name: string): void => {
    writeFileSync(join(tempDir, `${name}.md`), `---\nname: ${name}\ndescription: Integration test agent\n---\nbody\n`);
  };

  it("factory-time description lacks the integration agent; session_start refresh adds it", () => {
    writeIntegrationAgent("integration-scout");
    const { registrations, emitter } = registerExtension(() => {
      // Another extension contributes the agent dir when :ready fires.
      addAgentsPaths([tempDir], "test-ext");
    });

    // Factory registered the tool exactly once, before any :ready listener ran.
    expect(registrations).toHaveLength(1);
    const factoryDesc = registrations[0].description;
    expect(factoryDesc).toContain("worker"); // bundled agent always present
    expect(factoryDesc).not.toContain("integration-scout"); // not yet registered

    // Fire session_start: handler resets paths, emits :ready (other extension
    // calls addAgentsPaths synchronously), then refreshes the description.
    emitter.emit("session_start");

    // A second registration happened with the refreshed description.
    expect(registrations).toHaveLength(2);
    const refreshedDesc = registrations[1].description;
    expect(refreshedDesc).toContain("worker");
    expect(refreshedDesc).toContain("integration-scout"); // now present
  });

  it("factory-time description carries the rule for `model`: the full schema is registered before the settings are read", () => {
    const { registrations } = registerExtension(() => {
      /* no-op: nothing contributed */
    });
    expect(registrations[0].description).toContain("Pass `model` only when the user explicitly asks");
    expect(registrations[0].description).not.toContain("Models available:");
  });

  it("does not re-register when the agent list is unchanged (idempotent)", () => {
    // No integration agent contributed by the ready listener.
    const { registrations, emitter } = registerExtension(() => {
      /* no-op: nothing contributed */
    });

    expect(registrations).toHaveLength(1);
    const before = registrations[0].description;

    emitter.emit("session_start");

    // Description identical → refreshToolDescription skips re-registration.
    expect(registrations).toHaveLength(1);
    expect(registrations[0].description).toBe(before);
  });

  it("an agent added AFTER session_start returns is not picked up until the next session_start", () => {
    const { registrations, emitter } = registerExtension(() => {
      addAgentsPaths([tempDir], "test-ext");
    });

    // First session_start: tempDir is empty → description has only bundled agents.
    emitter.emit("session_start");
    const lastAfterFirst = registrations[registrations.length - 1].description;
    expect(lastAfterFirst).toContain("worker");
    expect(lastAfterFirst).not.toContain("late-agent");

    // Now add an agent file AFTER session_start has returned.
    writeIntegrationAgent("late-agent");

    // No refresh in between: the stale description is still the last one.
    expect(registrations[registrations.length - 1].description).not.toContain("late-agent");

    // Next session_start re-discovers → picks up the late agent.
    emitter.emit("session_start");
    const lastAfterSecond = registrations[registrations.length - 1].description;
    expect(lastAfterSecond).toContain("late-agent");
  });
});

describe("selectable models + schema variant are frozen between refresh points", () => {
  beforeEach(() => {
    _resetAllTestHooks();
    _resetAgentsPaths();
    injectEmptyModelConfig();
  });

  afterEach(() => {
    _resetAllTestHooks();
    _resetAgentsPaths();
  });

  const registerExtension = (): { registrations: ToolDefinition[]; emitter: EventEmitter } => {
    const emitter = new EventEmitter();
    const events = new EventEmitter();
    const registrations: ToolDefinition[] = [];
    subagentExtension({
      on: ((event: string, handler: (...args: unknown[]) => unknown) => {
        emitter.on(event, handler);
        return () => emitter.off(event, handler);
      }) as ExtensionAPI["on"],
      events: {
        on: ((channel: string, handler: (data: unknown) => void) => {
          events.on(channel, handler);
          return () => events.off(channel, handler);
        }) as ExtensionAPI["events"]["on"],
        emit: ((channel: string, data: unknown) => events.emit(channel, data)) as ExtensionAPI["events"]["emit"],
      },
      registerTool: (tool: ToolDefinition) => {
        if (tool.name === "subagent") registrations.push(tool);
      },
      registerCommand: vi.fn(),
      registerMessageRenderer: vi.fn(),
      registerShortcut: vi.fn(),
      sendMessage: vi.fn(),
      appendEntry: vi.fn(),
      getSessionName: vi.fn(() => "models-freeze-session"),
    } as unknown as ExtensionAPI);
    return { registrations, emitter };
  };

  const AVAILABLE = [
    { provider: "zai", id: "glm-5" },
    { provider: "local", id: "qwen" },
  ];

  /** A session context whose scoped models (pi's enabledModels) are `scoped`. */
  const ctxWith = (scoped: Array<{ provider: string; id: string }>) => ({
    modelRegistry: { getAvailable: () => AVAILABLE },
    scopedModels: scoped.map((model) => ({ model })),
  });

  const last = (registrations: ToolDefinition[]) => registrations[registrations.length - 1];

  /** Top-level and per-item property names of a registered parameter schema. */
  const schemaFields = (tool: ToolDefinition) => {
    const props = (tool.parameters as { properties: Record<string, { items?: { properties: object } }> }).properties;
    return {
      call: Object.keys(props),
      task: Object.keys(props.tasks.items?.properties ?? {}),
      chain: Object.keys(props.chain.items?.properties ?? {}),
    };
  };

  /** Descriptions of the `model` property at the call level and per `tasks[]` / `chain[]` item. */
  const modelDescriptions = (tool: ToolDefinition): Array<string | undefined> => {
    type Prop = { description?: string; items?: { properties: Record<string, { description?: string }> } };
    const props = (tool.parameters as { properties: Record<string, Prop> }).properties;
    return [
      props.model?.description,
      props.tasks.items?.properties.model?.description,
      props.chain.items?.properties.model?.description,
    ];
  };

  it("lists pi's enabled models in the description at session_start", () => {
    setTestSettings(null);
    const { registrations, emitter } = registerExtension();
    emitter.emit("session_start", { type: "session_start", reason: "startup" }, ctxWith(AVAILABLE));
    expect(last(registrations).description).toContain("Models available: zai/glm-5, local/qwen.");
  });

  it("the agent-selectable-models key wins over enabled models", () => {
    setTestSettings(null);
    _setLoadSubagentModelConfig(() => ({
      "subagent-models": {},
      "default-model": null,
      "agent-selectable-models": ["local/*"],
    }));
    const { registrations, emitter } = registerExtension();
    emitter.emit("session_start", { type: "session_start", reason: "startup" }, ctxWith(AVAILABLE));
    expect(last(registrations).description).toContain("Models available: local/qwen.");
  });

  it("without a list: the rule for `model` stays, the models sentence is omitted", () => {
    setTestSettings(null);
    const { registrations, emitter } = registerExtension();
    emitter.emit("session_start", { type: "session_start", reason: "startup" }, ctxWith([]));
    const description = last(registrations).description;
    expect(description).toContain("Pass `model` only when the user explicitly asks");
    expect(description).not.toContain("Models available:");
  });

  it("override off: registers the schema without model fields and no models sentence", () => {
    setTestSettings({ modelOverride: "off" });
    const { registrations, emitter } = registerExtension();
    emitter.emit("session_start", { type: "session_start", reason: "startup" }, ctxWith(AVAILABLE));
    const tool = last(registrations);
    expect(tool.description).not.toContain("Pass `model`");
    expect(tool.description).not.toContain("Models available:");
    const fields = schemaFields(tool);
    expect(fields.call).not.toContain("model");
    expect(fields.task).not.toContain("model");
    expect(fields.chain).not.toContain("model");
  });

  it("an empty agent-selectable-models list offers no model fields (no model may be chosen)", () => {
    setTestSettings(null);
    _setLoadSubagentModelConfig(() => ({
      "subagent-models": {},
      "default-model": null,
      "agent-selectable-models": [],
    }));
    const { registrations, emitter } = registerExtension();
    emitter.emit("session_start", { type: "session_start", reason: "startup" }, ctxWith(AVAILABLE));
    const tool = last(registrations);
    expect(tool.description).not.toContain("Pass `model`");
    expect(tool.description).not.toContain("Models available:");
    const fields = schemaFields(tool);
    expect(fields.call).not.toContain("model");
    expect(fields.task).not.toContain("model");
  });

  it("override on: the schema offers call-level and per-item model fields", () => {
    setTestSettings(null);
    const { registrations, emitter } = registerExtension();
    emitter.emit("session_start", { type: "session_start", reason: "startup" }, ctxWith(AVAILABLE));
    const fields = schemaFields(last(registrations));
    expect(fields.call).toContain("model");
    expect(fields.task).toContain("model");
    expect(fields.chain).toContain("model");
    // The rule and the list are announced together; the fields say only when to pass a model.
    expect(last(registrations).description).toContain(
      "Each subagent gets its model from the user's configuration. Pass `model` only when the user explicitly asks to use a specific model for a task or has explicitly allowed you to choose on your own. Models available: zai/glm-5, local/qwen.",
    );
    expect(modelDescriptions(last(registrations))).toEqual([
      "Optional model override for subagent over the user's configuration.",
      "Optional model override for subagent over the user's configuration; overrides the call-level model.",
      "Optional model override for subagent over the user's configuration; overrides the call-level model.",
    ]);
  });

  it("settings edits mid-session reach the description and schema only at the next compaction", () => {
    const settings = setTestSettings(null);
    const { registrations, emitter } = registerExtension();
    emitter.emit("session_start", { type: "session_start", reason: "startup" }, ctxWith(AVAILABLE));
    const countAfterStart = registrations.length;

    settings.modelOverride = "off";
    expect(registrations).toHaveLength(countAfterStart); // nothing re-registered yet

    emitter.emit("session_compact", { type: "session_compact", reason: "threshold" }, ctxWith(AVAILABLE));
    expect(registrations).toHaveLength(countAfterStart + 1);
    expect(schemaFields(last(registrations)).call).not.toContain("model");
  });

  it("compaction picks up a changed enabled-models list, and skips re-registration when nothing changed", () => {
    setTestSettings(null);
    const { registrations, emitter } = registerExtension();
    emitter.emit("session_start", { type: "session_start", reason: "startup" }, ctxWith(AVAILABLE));
    const countAfterStart = registrations.length;

    emitter.emit("session_compact", { type: "session_compact", reason: "threshold" }, ctxWith(AVAILABLE));
    expect(registrations).toHaveLength(countAfterStart);

    emitter.emit("session_compact", { type: "session_compact", reason: "threshold" }, ctxWith([AVAILABLE[1]]));
    expect(registrations).toHaveLength(countAfterStart + 1);
    expect(last(registrations).description).toContain("Models available: local/qwen.");
  });
});
