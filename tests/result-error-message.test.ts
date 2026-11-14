// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import { describe, expect, test } from "vitest";
import { __internal } from "../src/extension.js";
import { createDefaultProgress } from "../src/progress-tracking.js";
import { failureReason } from "../src/report.js";
import type { SingleResult } from "../src/types.js";

const { isResultError } = __internal;

/** Minimal SingleResult-shaped object for the helpers (they read errorMessage/stderr/output/exitCode/stopReason). */
function result(
  fields: Partial<{
    errorMessage: string | undefined;
    stderr: string;
    output: string;
    exitCode: number;
    stopReason: string;
  }>,
): SingleResult {
  return {
    agent: "test-agent",
    task: "test-task",
    exitCode: 1,
    stderr: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
    stopReason: "error",
    errorMessage: undefined,
    progress: createDefaultProgress("test-agent", "test-task", {}),
    output: "",
    filesChanged: [],
    testsRan: false,
    ...fields,
  };
}

describe("isResultError", () => {
  test("non-zero exit, error, or aborted stopReason → error", () => {
    expect(isResultError(result({ exitCode: 1, stopReason: "end_turn" }))).toBe(true);
    expect(isResultError(result({ exitCode: 0, stopReason: "error" }))).toBe(true);
    expect(isResultError(result({ exitCode: 0, stopReason: "aborted" }))).toBe(true);
  });

  test("clean run → not an error", () => {
    expect(isResultError(result({ exitCode: 0, stopReason: "end_turn" }))).toBe(false);
  });
});

/**
 * failureReason is the consumption-boundary sanitizer for a failed run's reason in the report
 * header. The raw child stderr accumulates unsanitized during the run; the reason surfaces the
 * crash cause (errorMessage ‖ stderr — a crashed subagent often has an empty errorMessage and its
 * stack trace in stderr) without ever reporting partial output.
 */
describe("failureReason", () => {
  test("prefers errorMessage, then stderr; never falls back to output", () => {
    expect(failureReason(result({ errorMessage: "killed", stderr: "trace" }))).toBe("killed");
    expect(failureReason(result({ stderr: "TypeError: undefined is not a function" }))).toBe(
      "TypeError: undefined is not a function",
    );
    expect(failureReason(result({ output: "some output" }))).toBe("");
    expect(failureReason(result({}))).toBe("");
  });

  test("strips ANSI/OSC/C0 control chars", () => {
    const out = failureReason(result({ errorMessage: "\x1b[31mboom\x1b[0m \x1b]8;;https://evil\x07x\x00y" }));
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("]8;;");
    expect(out).not.toContain("\x00");
    expect(out).toContain("boom");
  });

  test("flattens a multi-line stack trace into one header line, dropping blank lines", () => {
    const out = failureReason(
      result({ stderr: "\x1b[31mError: boom\x1b[0m\n    at foo (bar.ts:12)\n\n    at baz (qux.ts:7)" }),
    );
    expect(out).toBe("Error: boom at foo (bar.ts:12) at baz (qux.ts:7)");
  });

  test("caps excessively long stderr", () => {
    const long = `Error: big\n${"x".repeat(2000)}`;
    const out = failureReason(result({ stderr: long }));
    expect(out.length).toBeLessThan(long.length);
    expect(out.endsWith("…")).toBe(true);
    expect(out.startsWith("Error: big")).toBe(true);
  });
});
