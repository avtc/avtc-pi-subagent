// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import { beforeEach, describe, expect, it } from "vitest";
import type { RequestedModelCheck } from "../src/model-allowlist.js";
import {
  _resetGlobCache,
  _resetRotationCounters,
  type ModelResolverHook,
  resolveModelLayered,
} from "../src/model-resolution.js";
import type { ModelOverrideMode } from "../src/schema.js";
import type { SubagentModelConfig } from "../src/subagent-config.js";
import { makeSubagentConfig } from "./test-helpers.js";

/**
 * Lock the layered precedence against the REAL `resolveModelLayered` function (the pure
 * precedence core the dispatch closure delegates to). This is NOT a hand-written simulation —
 * reordering the steps in the implementation WILL fail these tests.
 *
 *  agent-first:  requested → subagent-models → hooks → default-model
 *  config-first: subagent-models → requested → hooks → default-model
 *  off:          requested ignored → subagent-models → hooks → default-model
 *  then: agent.model ?? parentModel (handled in process-runner.ts)
 */

type Hook = ModelResolverHook;

const cfg = makeSubagentConfig;

/** Accept every requested model (the allowed-set check is covered by model-allowlist tests). */
const acceptAll = (m: string): RequestedModelCheck => ({ status: "ok", model: m });

const resolve = (agentName: string, explicitModel: string | undefined, config: SubagentModelConfig, hooks: Hook[]) =>
  resolveModelLayered(agentName, explicitModel, config, hooks, "agent-first", acceptAll).model;

const NO_REQUEST: string | undefined = undefined;
const NO_HOOKS: Hook[] = [];

describe("resolveModelLayered precedence", () => {
  beforeEach(() => {
    _resetRotationCounters();
    _resetGlobCache();
  });

  it("Phase 0 explicitModel beats Phase 1 config", () => {
    const c = cfg({ "*": "config/x" }, null);
    expect(resolve("a", "explicit/y", c, [() => undefined])).toBe("explicit/y");
  });

  it("Phase 1 config beats Phase 2 hook", () => {
    const c = cfg({ "*": "config/x" }, null);
    expect(resolve("a", undefined, c, [() => "hook/z"])).toBe("config/x");
  });

  it("Phase 2 hook beats Phase 3 default-model", () => {
    const c = cfg({}, "default/d");
    expect(resolve("a", undefined, c, [() => "hook/z"])).toBe("hook/z");
  });

  it("Phase 2 first-wins among multiple hooks", () => {
    const c = cfg({}, "default/d");
    expect(resolve("a", undefined, c, [() => "first", () => "second"])).toBe("first");
  });

  it("Phase 2 falls through when a hook returns undefined", () => {
    const c = cfg({}, "default/d");
    expect(resolve("a", undefined, c, [() => undefined, () => "second"])).toBe("second");
  });

  it("Phase 3 default-model beats Phase 4 fallthrough", () => {
    const c = cfg({}, "default/d");
    expect(resolve("a", undefined, c, [() => undefined])).toBe("default/d");
  });

  it("Phase 4 returns undefined when nothing configured and no hooks match", () => {
    const c = cfg({}, null);
    expect(resolve("a", undefined, c, [() => undefined])).toBeUndefined();
  });

  it("passes the resolver context { agentName, explicitModel } to each hook", () => {
    const c = cfg({}, null);
    const seen: Array<{ agentName: string; explicitModel: string | undefined }> = [];
    resolve("plan-reviewer", undefined, c, [
      (ctx) => {
        seen.push(ctx);
        return undefined;
      },
    ]);
    expect(seen).toEqual([{ agentName: "plan-reviewer", explicitModel: undefined }]);
  });
});

describe("resolveModelLayered override modes", () => {
  beforeEach(() => {
    _resetRotationCounters();
    _resetGlobCache();
  });

  const run = (
    mode: ModelOverrideMode,
    requested: string | undefined,
    config: SubagentModelConfig,
    check: (m: string) => RequestedModelCheck,
  ) => resolveModelLayered("worker", requested, config, NO_HOOKS, mode, check);

  const pinned = cfg({ worker: "config/x" }, "default/d");
  const unpinned = cfg({}, "default/d");

  it("agent-first: an accepted request beats subagent-models", () => {
    expect(run("agent-first", "req/y", pinned, acceptAll)).toEqual({ model: "req/y", ignored: undefined });
  });

  it("config-first: subagent-models beats the request, which is reported as pinned", () => {
    expect(run("config-first", "req/y", pinned, acceptAll)).toEqual({
      model: "config/x",
      ignored: { requested: "req/y", reason: "pinned" },
    });
  });

  it("config-first: the request beats hooks and default-model when no subagent-models key matches", () => {
    const hooked = resolveModelLayered("worker", "req/y", unpinned, [() => "hook/z"], "config-first", acceptAll);
    expect(hooked).toEqual({ model: "req/y", ignored: undefined });
  });

  it("off: the request is ignored as disabled and resolution proceeds as if absent", () => {
    expect(run("off", "req/y", unpinned, acceptAll)).toEqual({
      model: "default/d",
      ignored: { requested: "req/y", reason: "disabled" },
    });
  });

  it("a request outside the allowed set falls back and keeps the check's reason", () => {
    expect(run("agent-first", "req/y", pinned, () => ({ status: "not-allowed" }))).toEqual({
      model: "config/x",
      ignored: { requested: "req/y", reason: "not-allowed" },
    });
    expect(run("config-first", "req/y", unpinned, () => ({ status: "unknown" }))).toEqual({
      model: "default/d",
      ignored: { requested: "req/y", reason: "unknown" },
    });
  });

  it("uses the normalized model returned by the check", () => {
    expect(run("agent-first", "glm-5", unpinned, () => ({ status: "ok", model: "zai/glm-5" })).model).toBe("zai/glm-5");
  });

  it("no request: nothing is reported as ignored in any mode", () => {
    for (const mode of ["off", "config-first", "agent-first"] as const) {
      expect(run(mode, NO_REQUEST, pinned, acceptAll)).toEqual({ model: "config/x", ignored: undefined });
    }
  });

  it("hooks never see a requested model, even when the request was rejected", () => {
    const seen: Array<string | undefined> = [];
    resolveModelLayered(
      "worker",
      "req/y",
      cfg({}, null),
      [
        (ctx) => {
          seen.push(ctx.explicitModel);
          return undefined;
        },
      ],
      "config-first",
      () => ({ status: "not-allowed" }),
    );
    expect(seen).toEqual([undefined]);
  });
});
