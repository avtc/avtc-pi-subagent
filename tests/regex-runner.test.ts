// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Tests for the worker-thread regex runner. The runner executes regex tests in
// a worker so a catastrophic pattern can be terminated instead of freezing pi.

import { afterEach, describe, expect, it, vi } from "vitest";
import { runRegexTests, terminateRegexWorker } from "../src/regex-runner.js";

afterEach(() => terminateRegexWorker());

const GENEROUS_TIMEOUT_MS = 5000;
const SHORT_TIMEOUT_MS = 500;
const FLOORED_TIMEOUT_MS = 0;
const SLOW_INPUT = `${"a".repeat(2000)}!`;
const CATASTROPHIC = /(a+)+$/;
const WORKER_SHUTDOWN_MESSAGE = "Regex search was stopped (the session shut down). Re-run the query after reload.";

describe("runRegexTests", () => {
  it("returns boolean match results for each input string (batch, order-preserving)", async () => {
    const res = await runRegexTests(/foo/, ["foobar", "no match", "foo", ""], GENEROUS_TIMEOUT_MS);
    expect("results" in res).toBe(true);
    if ("results" in res) expect(res.results).toEqual([true, false, true, false]);
  });

  it("spans multiple result chunks (130 strings) with every index correct", async () => {
    // CHUNK_SIZE = 64: 130 strings spans three posted batches (64 + 64 + 2).
    // This verifies indices 64+ land at the correct results slots across
    // multiple batched postMessage calls on normal completion (no timeout).
    const total = 130;
    const inputs = Array.from({ length: total }, (_, i) => (i % 3 === 0 ? `match-${i}-foo` : `nomatch-${i}`));
    const res = await runRegexTests(/foo/, inputs, GENEROUS_TIMEOUT_MS);
    expect("results" in res).toBe(true);
    expect("testedCount" in res).toBe(false); // no testedCount on normal completion
    if ("results" in res) {
      expect(res.results).toHaveLength(total);
      for (let i = 0; i < total; i++) {
        expect(res.results[i], `index ${i}`).toBe(i % 3 === 0);
      }
    }
  });

  it("respects regex flags (case-insensitive)", async () => {
    const res = await runRegexTests(/foo/i, ["FOO", "bar"], GENEROUS_TIMEOUT_MS);
    if ("results" in res) expect(res.results).toEqual([true, false]);
  });

  it("returns empty results for an empty input list (no worker spawned)", async () => {
    const res = await runRegexTests(/x/, [], GENEROUS_TIMEOUT_MS);
    expect("results" in res).toBe(true);
    if ("results" in res) expect(res.results).toEqual([]);
  });

  it("terminates a catastrophic backtracking pattern on timeout, returning partial results", async () => {
    // (a+)+$ on a long non-matching string backtracks catastrophically on the
    // main thread; in the worker it is killed at the timeout. The outcome now
    // carries the PARTIAL results found so far + a timed-out marker (not a bare
    // error) so callers can surface what was matched.
    // the worker posts results in fixed-size chunks (CHUNK_SIZE = 64), so partial
    // results are captured at chunk boundaries: enough fast strings to fill
    // exactly one chunk (indices 0..63) before the catastrophic string (index
    // 70) hangs. testedCount is therefore exactly 64 (one posted chunk), the
    // untested tail (64..70) stays false, and the catastrophic slot itself is
    // never tested.
    const fast = Array.from({ length: 70 }, () => "plain text");
    const t0 = Date.now();
    const res = await runRegexTests(CATASTROPHIC, [...fast, SLOW_INPUT], SHORT_TIMEOUT_MS);
    const elapsed = Date.now() - t0;
    expect("testedCount" in res).toBe(true);
    expect("results" in res).toBe(true);
    if ("testedCount" in res && "results" in res) {
      // killed promptly, not after the pattern's natural (multi-second+) runtime
      expect(elapsed).toBeLessThan(2000);
      // exactly one posted chunk (the 64 fast strings) before the hang
      expect(res.testedCount).toBe(64);
      expect(res.timedOutMs).toBeGreaterThanOrEqual(SHORT_TIMEOUT_MS);
      // the posted chunk is correct: indices 0..63 all tested false (no match);
      // the untested tail (64..70) stays false (default).
      expect(res.results).toHaveLength(71);
      expect(res.results.slice(0, 64).every((r) => r === false)).toBe(true);
      expect(res.results.slice(64).every((r) => r === false)).toBe(true);
    }
  });

  it("keeps the main thread responsive while the worker is stuck on a slow pattern", async () => {
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 50);
    await runRegexTests(CATASTROPHIC, [SLOW_INPUT], 400);
    clearInterval(interval);
    // the main thread ticked at least once while the worker ran (responsive)
    expect(ticks).toBeGreaterThanOrEqual(1);
  });

  it("timeout 0 is clamped to the minimum floor (a fast pattern still completes)", async () => {
    // a 0 timeout is floored to the minimum so a catastrophic pattern cannot
    // freeze the reused worker; a fast pattern completes well within the floor
    // and returns normally.
    const res = await runRegexTests(/foo/, ["foobar"], FLOORED_TIMEOUT_MS);
    if ("results" in res) expect(res.results).toEqual([true]);
  });

  it("a NaN timeout is floored to the minimum (no immediate-kill)", async () => {
    // a NaN timeout must not fire immediately (killing the worker at 0 tested) —
    // it is floored to the minimum so a fast pattern still completes.
    const res = await runRegexTests(/foo/, ["foobar"], Number.NaN);
    if ("results" in res) expect(res.results).toEqual([true]);
  });
});

describe("terminateRegexWorker (shutdown teardown)", () => {
  it("discards the worker so the next call respawns (no leak across reload)", async () => {
    // first call creates a worker
    await runRegexTests(/foo/, ["foobar"], GENEROUS_TIMEOUT_MS);
    // shutdown discards it
    terminateRegexWorker();
    // a subsequent call must still work — a fresh worker is spawned
    const res = await runRegexTests(/foo/, ["foobar"], GENEROUS_TIMEOUT_MS);
    expect("results" in res).toBe(true);
    if ("results" in res) expect(res.results).toEqual([true]);
  });

  it("fails an in-flight request with the shutdown message instead of leaving it pending", async () => {
    const inFlight = runRegexTests(CATASTROPHIC, [SLOW_INPUT], GENEROUS_TIMEOUT_MS);
    terminateRegexWorker();
    const res = await inFlight;
    expect("error" in res).toBe(true);
    if ("error" in res) expect(res.error).toBe(WORKER_SHUTDOWN_MESSAGE);
  });
});

describe("runRegexTests without a worker thread", () => {
  afterEach(() => {
    vi.doUnmock("node:worker_threads");
    vi.resetModules();
  });

  it("refuses the batch (returns an error) when the worker cannot spawn", async () => {
    // restricted runtimes where worker_threads is unavailable hit the catch in
    // runRegexTests. Running an interruptible pattern unprotected on the main
    // thread (the static guard has known gaps) would risk freezing the host, so
    // the batch is refused instead. Mock the Worker constructor to throw.
    vi.doMock("node:worker_threads", () => ({
      Worker: class {
        constructor() {
          throw new Error("worker_threads unavailable in this runtime");
        }
      },
    }));
    vi.resetModules();
    const { runRegexTests: fallbackRun } = await import("../src/regex-runner.js");

    const res = await fallbackRun(/foo/, ["foobar", "no match", "foo"], GENEROUS_TIMEOUT_MS);
    // the fallback refuses rather than running unprotected on the main thread
    expect("error" in res).toBe(true);
    if ("error" in res) {
      expect(res.error).toBe(
        "Regex search is unavailable in this runtime (worker threads could not start). Try a simpler pattern or list without a query.",
      );
    }
  });
});
