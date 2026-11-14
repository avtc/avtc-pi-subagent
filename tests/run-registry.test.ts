// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDiscoveryResult } from "../src/agents.js";
import { _resetAllTestHooks, _setDiscoverAgents, _setSpawn } from "../src/extension.js";
import {
  _getCall,
  _getRun,
  _resetRunRegistry,
  createCall,
  createRun,
  sharedGate,
  sharedProcessRegistry,
} from "../src/run-registry.js";
import {
  createFakeProcess,
  EXIT_CODE_SUCCESS,
  injectEmptyModelConfig,
  registerSubagentExtension,
  setTestSettings,
} from "./test-helpers.js";

const NEW_RUN = {
  agent: "worker",
  task: "t",
  cwd: undefined,
  sessionFile: "/s.jsonl",
  isFork: false,
  model: undefined,
  modelIgnored: undefined,
};
const FOREGROUND = false;

describe("run registry", () => {
  beforeEach(() => _resetRunRegistry());
  afterEach(() => _resetRunRegistry());

  it("allocates per-session incremental ids for calls and runs", () => {
    const c1 = createCall("parallel", FOREGROUND);
    const s1 = createRun(c1, NEW_RUN);
    const s2 = createRun(c1, NEW_RUN);
    const c2 = createCall("single", FOREGROUND);
    const s3 = createRun(c2, NEW_RUN);
    expect([c1.id, c2.id]).toEqual(["c1", "c2"]);
    expect([s1.id, s2.id, s3.id]).toEqual(["s1", "s2", "s3"]);
    expect(c1.runIds).toEqual(["s1", "s2"]);
    expect(s3.callId).toBe("c2");
    expect(s1.status).toBe("queued");
  });

  it("reset clears records and restarts the counters", () => {
    createRun(createCall("single", FOREGROUND), NEW_RUN);
    _resetRunRegistry();
    expect(_getRun("s1")).toBeUndefined();
    expect(createCall("single", FOREGROUND).id).toBe("c1");
  });

  it("shares one gate and one process registry, re-binding the gate's limit source", () => {
    const gate = sharedGate(() => 1);
    expect(sharedGate(() => 7)).toBe(gate);
    expect(gate.limit).toBe(7);
    expect(sharedProcessRegistry()).toBe(sharedProcessRegistry());
  });
});

describe("dispatch records every run in the registry", () => {
  const spawnMock = vi.fn();
  const procs: ChildProcess[] = [];
  let tool: ToolDefinition;
  const ctx = { cwd: process.cwd(), hasUI: false } as unknown as Parameters<ToolDefinition["execute"]>[4];

  const AGENTS = {
    agents: [
      { name: "worker", description: "w", filePath: "/tmp/worker.md", systemPrompt: "p", model: "front/matter" },
      { name: "reviewer", description: "r", filePath: "/tmp/reviewer.md", systemPrompt: "p" },
    ],
    bundledAgents: [],
    projectAgentsDir: null,
    extensionAgentDirs: [],
    overrideNames: new Set(),
  };

  beforeEach(() => {
    _resetAllTestHooks();
    setTestSettings(null);
    injectEmptyModelConfig();
    procs.length = 0;
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => {
      const p = createFakeProcess();
      procs.push(p);
      return p;
    });
    _setSpawn(spawnMock);
    _setDiscoverAgents(() => AGENTS as unknown as AgentDiscoveryResult);
    const registrations: ToolDefinition[] = [];
    registerSubagentExtension({ registrations });
    tool = registrations[0];
  });

  afterEach(() => _resetAllTestHooks());

  const waitForProcs = async (n: number) => {
    const start = Date.now();
    while (procs.length < n) {
      if (Date.now() - start > 2000) throw new Error(`expected ${n} spawns, got ${procs.length}`);
      await new Promise((r) => setTimeout(r, 1));
    }
  };

  const finish = (proc: ChildProcess, text: string, exitCode: number) => {
    (proc.stdout as EventEmitter).emit(
      "data",
      Buffer.from(
        `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`,
      ),
    );
    proc.emit("close", exitCode);
  };

  const sessionArg = (callIndex: number) => {
    const args = spawnMock.mock.calls[callIndex]?.[1] as string[];
    return args[args.indexOf("--session") + 1];
  };

  it("single: one call, one run with model + the session file the child is started with", async () => {
    const pending = tool.execute("id", { agent: "worker", task: "do it" }, undefined, undefined, ctx);
    await waitForProcs(1);
    const run = _getRun("s1");
    expect(run?.status).toBe("queued");
    expect(run?.model).toBe("front/matter");
    expect(run?.sessionFile).toBe(sessionArg(0));
    finish(procs[0], "done", EXIT_CODE_SUCCESS);
    await pending;
    expect(run?.status).toBe("completed");
    expect(run?.result?.output).toBe("done");
    expect(_getCall("c1")).toMatchObject({ mode: "single", runIds: ["s1"], state: "finished", background: false });
  });

  it("parallel: one run per task, each with its own status", async () => {
    const pending = tool.execute(
      "id",
      {
        tasks: [
          { agent: "worker", task: "a" },
          { agent: "reviewer", task: "b" },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    await waitForProcs(2);
    finish(procs[0], "ok", EXIT_CODE_SUCCESS);
    finish(procs[1], "bad", 1);
    await pending;
    expect(_getCall("c1")?.runIds).toEqual(["s1", "s2"]);
    expect(_getRun("s1")?.status).toBe("completed");
    expect(_getRun("s2")?.status).toBe("failed");
  });

  it("chain: steps after a failure are marked skipped; started steps carry the substituted task", async () => {
    const pending = tool.execute(
      "id",
      {
        chain: [
          { agent: "worker", task: "first" },
          { agent: "worker", task: "second after {previous}" },
          { agent: "reviewer", task: "third" },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    await waitForProcs(1);
    expect(_getCall("c1")?.runIds).toEqual(["s1", "s2", "s3"]); // all steps known at dispatch
    finish(procs[0], "out1", EXIT_CODE_SUCCESS);
    await waitForProcs(2);
    finish(procs[1], "", 1);
    await pending;
    expect(_getRun("s2")?.task).toBe("second after out1");
    expect(_getRun("s2")?.status).toBe("failed");
    expect(_getRun("s3")?.status).toBe("skipped");
  });
});
