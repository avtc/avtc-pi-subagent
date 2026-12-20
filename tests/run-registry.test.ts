// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _resetAllTestHooks } from "../src/extension.js";
import {
  _resetRunRegistry,
  canSteer,
  createCall,
  createRun,
  getCall,
  getRun,
  queueMessage,
  requestStop,
  sharedGate,
  sharedProcessRegistry,
  steerRun,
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
    expect(getRun("s1")).toBeUndefined();
    expect(createCall("single", FOREGROUND).id).toBe("c1");
  });

  it("shares one gate and one process registry, re-binding the gate's limit source", () => {
    const gate = sharedGate(() => 1);
    expect(sharedGate(() => 7)).toBe(gate);
    expect(gate.limit).toBe(7);
    expect(sharedProcessRegistry()).toBe(sharedProcessRegistry());
  });

  it("a run waiting to start holds messages in order (steer or continue) and can be steered", () => {
    const run = createRun(createCall("chain", FOREGROUND), NEW_RUN);
    expect(canSteer(run)).toBe(true);
    expect(steerRun(run, "first")).toBe("queued");
    expect(queueMessage(run, "second")).toBe(true);
    expect(run.queuedMessages).toEqual(["first", "second"]);
  });

  it("a run that will not start (stop requested) or has ended holds no messages", () => {
    const stopping = createRun(createCall("single", FOREGROUND), NEW_RUN);
    requestStop(stopping);
    expect(canSteer(stopping)).toBe(false);
    expect(steerRun(stopping, "x")).toBe("not-running");

    const ended = createRun(createCall("single", FOREGROUND), NEW_RUN);
    ended.status = "completed";
    expect(queueMessage(ended, "x")).toBe(false);
    expect([stopping.queuedMessages, ended.queuedMessages]).toEqual([[], []]);

    const recordedBeforeReload = createRun(createCall("single", FOREGROUND), NEW_RUN);
    recordedBeforeReload.queuedMessages = undefined; // its starter does not read held messages
    expect(canSteer(recordedBeforeReload)).toBe(false);
    expect(steerRun(recordedBeforeReload, "x")).toBe("not-running");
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
    const run = getRun("s1");
    expect(run?.status).toBe("running");
    expect(run?.model).toBe("front/matter");
    expect(run?.sessionFile).toBe(sessionArg(0));
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    await pending;
    expect(run?.status).toBe("completed");
    expect(run?.result?.finalAnswer).toBe("done");
    expect(run?.handle).toBeUndefined();
    expect(getCall("c1")).toMatchObject({ mode: "single", runIds: ["s1"], state: "finished", background: false });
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

  const AVAILABLE_MODELS = [
    { provider: "zai", id: "glm-5" },
    { provider: "local", id: "qwen" },
  ];

  /** Point the harness ctx at the given scoped models (pi's /scoped-models set) + parent model. */
  const withScoped = (scoped: Array<{ provider: string; id: string }>) => {
    Object.assign(h.ctx, {
      model: { provider: "zai", id: "glm-5" },
      modelRegistry: { getAvailable: () => AVAILABLE_MODELS },
      scopedModels: scoped.map((model) => ({ model })),
    });
  };

  const startSession = () => h.emitter.emit("session_start", { type: "session_start", reason: "startup" }, h.ctx);

  it("dispatch honors a model added to the scoped set mid-session (after the description refresh)", async () => {
    withScoped([AVAILABLE_MODELS[0]]);
    startSession();
    // The user adds local/qwen via /scoped-models mid-session: pi updates the live scoped set
    // with no event, so no refresh point runs — dispatch must still accept the model.
    withScoped(AVAILABLE_MODELS);
    const pending = tool.execute(
      "id",
      { agent: "worker", task: "t", model: "local/qwen" },
      NO_SIGNAL,
      NO_UPDATES,
      h.ctx,
    );
    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    const result = await pending;
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("completed · local/qwen");
    expect(text).not.toContain("ignored");
  });

  it("dispatch rejects a model removed from the scoped set mid-session", async () => {
    withScoped(AVAILABLE_MODELS);
    startSession();
    withScoped([AVAILABLE_MODELS[0]]);
    const pending = tool.execute(
      "id",
      { agent: "worker", task: "t", model: "local/qwen" },
      NO_SIGNAL,
      NO_UPDATES,
      h.ctx,
    );
    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    const result = await pending;
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("(requested local/qwen ignored: not in allowed models)");
  });

  it("clearing the last scoped model mid-session leaves any model request allowed", async () => {
    withScoped([AVAILABLE_MODELS[0]]);
    startSession();
    // pi reports an empty scoped set both for "all models enabled" and "none enabled". With no
    // agent-selectable-models key this means no restriction, so the description lists no models.
    withScoped([]);
    const pending = tool.execute(
      "id",
      { agent: "worker", task: "t", model: "local/qwen" },
      NO_SIGNAL,
      NO_UPDATES,
      h.ctx,
    );
    await waitForProcs(h.procs, 1);
    finishChild(h.procs[0], "done", EXIT_CODE_SUCCESS);
    const result = await pending;
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("completed · local/qwen");
    expect(text).not.toContain("ignored");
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
    expect(getCall("c1")?.runIds).toEqual(["s1", "s2"]);
    expect(getRun("s1")?.status).toBe("completed");
    expect(getRun("s2")?.status).toBe("failed");
  });

  it("chain: steps after a failure are marked skipped; started steps carry the substituted task", async () => {
    const chain = [
      { agent: "worker", task: "first" },
      { agent: "worker", task: "second after {previous}" },
      { agent: "reviewer", task: "third" },
    ];
    const pending = tool.execute("id", { chain }, NO_SIGNAL, NO_UPDATES, h.ctx);
    await waitForProcs(h.procs, 1);
    expect(getCall("c1")?.runIds).toEqual(["s1", "s2", "s3"]); // all steps known at dispatch
    finishChild(h.procs[0], "out1", EXIT_CODE_SUCCESS);
    await waitForProcs(h.procs, 2);
    finishChild(h.procs[1], "", 1);
    await pending;
    expect(getRun("s2")?.task).toBe("second after out1");
    expect(getRun("s2")?.status).toBe("failed");
    expect(getRun("s3")?.status).toBe("skipped");
  });
});
