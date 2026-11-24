// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Tests for the regex query of `subagent_control list`: what a query is matched
// against (the run's card fields, never its transcript), how a timeout is reported,
// and the errors rejected before anything runs.

import { describe, expect, it } from "vitest";
import { createPlaceholderResult } from "../src/progress-tracking.js";
import { terminateRegexWorker } from "../src/regex-runner.js";
import type { SubagentRun } from "../src/run-registry.js";
import {
  compileQuery,
  formatSearchList,
  QUERY_MAX_CHARS,
  runCardFields,
  SEARCH_TIMEOUT_MS,
  type SearchHits,
  searchRuns,
  timeoutNote,
} from "../src/run-search.js";

const TEST_TIMEOUT_MS = 1000;
const NO_TIMEOUT: number | null = null;
const KILL_GRACE_MS = 400;
const START_MS = 1_000_000;
const RUN_MS = 65_000;
const SLOW_TASK = `${"a".repeat(400)}c`;
/** Passes the static check; its four wildcards make it hang on SLOW_TASK. */
const POLYNOMIAL_QUERY = "fix|.*a.*a.*a.*b";
/** Enough runs before the slow one to post one 64-string chunk of results. */
const FAST_RUNS = 12;
/** Runs whose first field lies in the posted chunk; only the first nine are fully tested. */
const REACHED_RUNS = 10;
const FULLY_TESTED_RUNS = 9;
const TOTAL_RUNS = FAST_RUNS + 1;

type RunSpec = Partial<SubagentRun> & Pick<SubagentRun, "id" | "agent" | "task">;

function mkRun(spec: RunSpec): SubagentRun {
  return {
    callId: "c7",
    sessionFile: `/sessions/${spec.id}.jsonl`,
    status: "completed",
    started: true,
    ...spec,
  } as unknown as SubagentRun;
}

const reviewer = mkRun({ id: "s1", agent: "reviewer", task: "Review the panel", status: "running" });
const workerResult = createPlaceholderResult({
  agent: "worker",
  task: "Fix the panel",
  model: "local-server/hy3",
  startTime: START_MS,
  endTime: START_MS + RUN_MS,
});
workerResult.finalAnswer = "Done: panel fixed";
const worker = mkRun({ id: "s2", agent: "worker", task: "Fix the panel", result: workerResult });

const ids = (runs: readonly SubagentRun[]): string[] => runs.map((run) => run.id);

describe("runCardFields", () => {
  it("starts with the list line, then the card's fields one per entry", () => {
    const fields = runCardFields(worker);
    expect(fields[0]).toBe(
      "s2 worker · completed · local-server/hy3 · 00:01:05 · call c7 · session: /sessions/s2.jsonl",
    );
    expect(fields.slice(1)).toEqual([
      "s2",
      "worker",
      "Fix the panel",
      "completed",
      "local-server/hy3",
      "c7",
      "/sessions/s2.jsonl",
      "Done: panel fixed",
    ]);
  });

  it("leaves out the fields a run does not have (no model, no answer yet)", () => {
    expect(runCardFields(reviewer)).toEqual([
      "s1 reviewer · running · (pi default) · call c7 · session: /sessions/s1.jsonl",
      "s1",
      "reviewer",
      "Review the panel",
      "running",
      "c7",
      "/sessions/s1.jsonl",
    ]);
  });

  it("falls back to the answer a run delivered when it has no live result", () => {
    const restored = mkRun({ id: "s3", agent: "worker", task: "t", deliveredAnswer: "restored answer" });
    expect(runCardFields(restored).at(-1)).toBe("restored answer");
  });
});

describe("searchRuns", () => {
  const find = async (query: string): Promise<string[]> => {
    const found = await searchRuns([reviewer, worker], new RegExp(query), TEST_TIMEOUT_MS);
    if ("error" in found) throw new Error(found.error);
    expect(found).toMatchObject({ tested: 2, timedOutAfterMs: null });
    return ids(found.matched);
  };

  it("tests every field on its own, so anchored patterns match a field exactly", async () => {
    expect(await find("^reviewer$")).toEqual(["s1"]);
    expect(await find("^running$")).toEqual(["s1"]);
    expect(await find("^s2$")).toEqual(["s2"]);
    // case-insensitive only as an inline group — a bare (?i) is not valid in this engine
    expect(await find("(?i:^done: panel fixed$)")).toEqual(["s2"]);
  });

  it("matches the task, the answer, and the list line as the agent sees them", async () => {
    expect(await find("panel")).toEqual(["s1", "s2"]);
    expect(await find("call c7")).toEqual(["s1", "s2"]);
    expect(await find("^panel$")).toEqual([]);
    expect(await find("never-written-anywhere")).toEqual([]);
  });

  it("keeps the list order of the matching runs", async () => {
    const first = mkRun({ id: "s9", agent: "worker", task: "a" });
    const found = await searchRuns([first, reviewer, worker], /worker|reviewer/, TEST_TIMEOUT_MS);
    if ("error" in found) throw new Error(found.error);
    expect(ids(found.matched)).toEqual(["s9", "s1", "s2"]);
  });

  it("does not read the transcript", async () => {
    const secretive = mkRun({
      id: "s5",
      agent: "worker",
      task: "summarize",
      transcript: { items: [{ kind: "user", text: "only-in-the-transcript" }], dropped: 0 },
    });
    const found = await searchRuns([secretive], /only-in-the-transcript/, TEST_TIMEOUT_MS);
    if ("error" in found) throw new Error(found.error);
    expect(found.matched).toEqual([]);
  });

  it("returns an empty result for an empty list without touching the worker", async () => {
    expect(await searchRuns([], /x/, TEST_TIMEOUT_MS)).toEqual({ matched: [], tested: 0, timedOutAfterMs: null });
  });

  it("returns the runner's error when the worker cannot finish the query", async () => {
    // the query hangs in the worker until a shutdown terminates it mid-search
    const inFlight = searchRuns(
      [mkRun({ id: "s6", agent: "worker", task: SLOW_TASK })],
      /.*a.*a.*a.*b/,
      TEST_TIMEOUT_MS,
    );
    terminateRegexWorker();
    expect(await inFlight).toEqual({
      error: "Regex search was stopped (the session shut down). Re-run the query after reload.",
    });
  });

  it("stops a runaway query at the timeout and reports the runs reached so far", async () => {
    const fast = Array.from({ length: FAST_RUNS }, (_, i) =>
      mkRun({ id: `s${i + 1}`, agent: "worker", task: `fix ${i + 1}` }),
    );
    const slow = mkRun({ id: "slow", agent: "worker", task: SLOW_TASK });
    const compiled = compileQuery(POLYNOMIAL_QUERY); // passes the static check — the worker is the backstop
    if ("error" in compiled) throw new Error(compiled.error);

    const started = Date.now();
    const found = await searchRuns([...fast, slow], compiled.regex, TEST_TIMEOUT_MS);
    if ("error" in found) throw new Error(found.error);
    expect(Date.now() - started).toBeGreaterThanOrEqual(TEST_TIMEOUT_MS);
    expect(found).toMatchObject({ timedOutAfterMs: TEST_TIMEOUT_MS, tested: REACHED_RUNS });
    expect(ids(found.matched)).toEqual(Array.from({ length: FULLY_TESTED_RUNS }, (_, i) => `s${i + 1}`));
  });
});

describe("formatSearchList", () => {
  const hits = (matched: SubagentRun[], timedOutAfterMs: number | null): SearchHits => ({
    matched,
    tested: matched.length,
    timedOutAfterMs,
  });

  it("names the query and the count above the matching lines", () => {
    expect(formatSearchList("panel", [reviewer, worker], hits([reviewer], NO_TIMEOUT))).toBe(
      "Subagents in this session matching /panel/ (1 of 2):\n- s1 reviewer · running · (pi default) · call c7 · session: /sessions/s1.jsonl",
    );
  });

  it("says so when nothing matches", () => {
    expect(formatSearchList("zzz", [reviewer, worker], hits([], NO_TIMEOUT))).toBe(
      "No subagents in this session match /zzz/.",
    );
  });

  it("ends a stopped search with the timeout note, with or without matches", () => {
    const tail = "subagents before the kill. These are partial results; refine or narrow the query.";
    const withMatch = formatSearchList("panel", [reviewer, worker], hits([reviewer], TEST_TIMEOUT_MS));
    expect(withMatch.split("\n")).toHaveLength(3);
    expect(withMatch.split("\n").at(-1)).toBe(`Search timed out after 1s — tested 1 of 2 ${tail}`);
    expect(
      formatSearchList("zzz", [reviewer, worker], { matched: [], tested: 1, timedOutAfterMs: TEST_TIMEOUT_MS }),
    ).toBe(`No subagents in this session match /zzz/.\nSearch timed out after 1s — tested 1 of 2 ${tail}`);
  });
});

describe("compileQuery", () => {
  it("compiles a safe query as given (no flags; an inline group keeps its modifier)", () => {
    const compiled = compileQuery("(?i:reviewer)");
    if ("error" in compiled) throw new Error(compiled.error);
    expect(compiled.regex.source).toBe("(?i:reviewer)");
    expect(compiled.regex.flags).toBe("");
    expect(compiled.regex.test("REVIEWER")).toBe(true);
    const bare = compileQuery("(?i)reviewer");
    if ("error" in bare) {
      expect(bare.error).toMatch(/^Invalid regex "\(\?i\)reviewer": .+\. Retry with a fixed pattern\.$/);
    } else {
      throw new Error("a bare modifier group must not compile");
    }
    const empty = compileQuery("");
    if ("error" in empty) throw new Error(empty.error);
    expect(empty.regex.test("anything")).toBe(true);
  });

  it("rejects a pattern that does not compile", () => {
    const compiled = compileQuery("(");
    if ("error" in compiled) {
      expect(compiled.error).toMatch(/^Invalid regex "\(": .+\. Retry with a fixed pattern\.$/);
    } else {
      throw new Error("an unclosed group must not compile");
    }
  });

  it("rejects a pattern that may backtrack catastrophically", () => {
    expect(compileQuery("(a+)+$")).toEqual({
      error:
        'Regex "(a+)+$" may backtrack catastrophically (nested/overlapping quantifiers). Rewrite it without overlapping repetition.',
    });
  });

  it("rejects a query over the length limit before compiling it", () => {
    const longest = compileQuery("a".repeat(QUERY_MAX_CHARS));
    if ("error" in longest) throw new Error(longest.error);
    expect(compileQuery(`(${"a".repeat(QUERY_MAX_CHARS)}`)).toEqual({
      error: "Query too long (max 500 chars). Use a shorter regex.",
    });
  });
});

describe("timeoutNote", () => {
  it("names the timeout, the runs reached, and that the results are partial", () => {
    expect(timeoutNote(TEST_TIMEOUT_MS, REACHED_RUNS, TOTAL_RUNS)).toBe(
      "Search timed out after 1s — tested 10 of 13 subagents before the kill. These are partial results; refine or narrow the query.",
    );
    expect(timeoutNote(SEARCH_TIMEOUT_MS, 0, 1)).toBe(
      "Search timed out after 30s — tested 0 of 1 subagents before the kill. These are partial results; refine or narrow the query.",
    );
  });

  it("rounds a timeout to whole seconds", () => {
    expect(timeoutNote(TEST_TIMEOUT_MS + KILL_GRACE_MS, 0, 1)).toMatch(/^Search timed out after 1s /);
  });
});
