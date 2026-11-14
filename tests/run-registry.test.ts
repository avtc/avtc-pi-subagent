// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _resetAllTestHooks } from "../src/extension.js";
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
  createDispatchHarness,
  type DispatchHarness,
  EXIT_CODE_SUCCESS,
  finishChild,
  injectEmptyModelConfig,
  setTestSettings,
  waitForProcs,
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
const NO_STDIN = false;
const NO_SIGNAL: AbortSignal | undefined = undefined;
const NO_UPDATES: Parameters<ToolDefinition["execute"]>[3] = undefined;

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
  let h: DispatchHarness;
  let tool: ToolDefinition;

  beforeEach(() => {
    _resetAllTestHooks();
    setTestSettings(null);
    injectEmptyModelConfig();
    h = createDispatchHarness([{ name: "worker", model: "front/matter" }, { name: "reviewer" }], NO_STDIN);
    tool = h.tools.get("subagent") as ToolDefinition;
  });

  afterEach(() => _resetAllTestHooks());

  const sessionArg = (callIndex: number) => {
    const args = h.spawnMock.mock.calls[callIndex]?.[1] as string[];
    return args[args.indexOf("--session") + 1];
  };

  it("single: one call, one run with model + the session file the child is started with", async () => {
    const pending = tool.execute("id", { agent: "worker", task: "do it" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 1);
    const run = _getRun("s1");
    expect(run?.status).toBe("running");
    expect(run?.model).toBe("front/matter");
    expect(run?.sessionFile).toBe(sessionArg(0));
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await pending;
    expect(run?.status).toBe("completed");
    expect(run?.result?.finalAnswer).toBe("done");
    expect(run?.handle).toBeUndefined();
    expect(_getCall("c1")).toMatchObject({ mode: "single", runIds: ["s1"], state: "finished", background: false });
  });

  it("the foreground result is the call report: id, actual model + ignored request, session, final answer", async () => {
    const pending = tool.execute("id", { agent: "worker", task: "t", model: "nope/x" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "the answer", EXIT_CODE_SUCCESS);
    const result = await pending;
    const text = (result.content[0] as { text: string }).text;
    expect(text).toBe(
      [
        "Subagent call c1 finished: 1/1 completed.",
        `=== s1 worker · completed · front/matter (requested nope/x ignored: unknown model) ===\nsession: ${sessionArg(0)}\nthe answer`,
      ].join("\n\n"),
    );
    expect(result.isError).toBeUndefined();
  });

  it("a failed single call is an error result carrying the failure reason", async () => {
    const pending = tool.execute("id", { agent: "worker", task: "t" }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 1);
    (h.procs[0].stderr as unknown as { emit: (e: string, d: Buffer) => void }).emit(
      "data",
      Buffer.from("Error: crashed"),
    );
    h.procs[0].emit("close", 1);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("=== s1 worker · failed: Error: crashed ===");
  });

  it("parallel: one run per task, each with its own status", async () => {
    const tasks = [
      { agent: "worker", task: "a" },
      { agent: "reviewer", task: "b" },
    ];
    const pending = tool.execute("id", { tasks }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 2);
    finishChild(h.procs[0], "ok", EXIT_CODE_SUCCESS);
    finishChild(h.procs[1], "bad", 1);
    await pending;
    expect(_getCall("c1")?.runIds).toEqual(["s1", "s2"]);
    expect(_getRun("s1")?.status).toBe("completed");
    expect(_getRun("s2")?.status).toBe("failed");
  });

  it("chain: steps after a failure are marked skipped; started steps carry the substituted task", async () => {
    const chain = [
      { agent: "worker", task: "first" },
      { agent: "worker", task: "second after {previous}" },
      { agent: "reviewer", task: "third" },
    ];
    const pending = tool.execute("id", { chain }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 1);
    expect(_getCall("c1")?.runIds).toEqual(["s1", "s2", "s3"]); // all steps known at dispatch
    finishChild(h.procs[0], "out1", EXIT_CODE_SUCCESS);
    await waitForProcs(h.procs, 2);
    finishChild(h.procs[1], "", 1);
    await pending;
    expect(_getRun("s2")?.task).toBe("second after out1");
    expect(_getRun("s2")?.status).toBe("failed");
    expect(_getRun("s3")?.status).toBe("skipped");
  });
});
