// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Regex filtering of the session's subagent list (`subagent_control list` with a `query`).
//
// A query is tested against the fields of a run's card one by one — the line the list
// shows, and then its id, agent, task, status, model, call id, session file, and last
// message — so an anchored pattern such as `^reviewer$` matches a field exactly and a
// phrase copied from the list matches the line. Transcripts are not searched.
//
// Every pattern passes a static safety check and then runs in a worker thread with a
// timeout (regex-runner.ts), so a runaway pattern cannot freeze pi; when the timeout
// fires, the runs reached so far are reported as partial results.

import { runRegexTests } from "./regex-runner.js";
import { formatDuration } from "./rendering.js";
import { lastMessage } from "./report.js";
import type { SubagentRun } from "./run-registry.js";
import { isSafeRegex } from "./safe-regex.js";

/** Longest query accepted; a longer one is rejected before it is compiled. */
export const QUERY_MAX_CHARS = 500;
/** How long a query may run before its worker is killed; the runs reached so far are kept. */
export const SEARCH_TIMEOUT_MS = 30_000;
const LIST_BULLET = "- ";
const MS_PER_SECOND = 1000;

/** One line of the list: id, agent, status, model, elapsed time, call id, and session file. */
export function listLine(run: SubagentRun): string {
  const parts = [`${run.id} ${run.agent}`, run.status, run.result?.model ?? run.model ?? "(pi default)"];
  const start = run.result?.startTime;
  if (run.started && start !== undefined) {
    const end = run.status === "running" ? Date.now() : (run.result?.endTime ?? Date.now());
    parts.push(formatDuration(end - start));
  }
  parts.push(`call ${run.callId}`, `session: ${run.sessionFile}`);
  return `${LIST_BULLET}${parts.join(" · ")}`;
}

/** The texts a query is tested against, in this order: the list line without its bullet, the
 *  card's fields, the last message. A field a run does not have is left out. */
export function runCardFields(run: SubagentRun): string[] {
  const elapsed = listLine(run);
  const fields = [
    elapsed.slice(LIST_BULLET.length),
    run.id,
    run.agent,
    run.task,
    run.status,
    run.model ?? "",
    run.result?.model ?? "",
    run.callId,
    run.sessionFile,
    lastMessage(run) || run.deliveredAnswer || "",
  ];
  return fields.filter((field) => field.length > 0);
}

export type CompiledQuery = { regex: RegExp } | { error: string };

/** Compile a list query, or explain why it cannot run (too long, invalid, unsafe). */
export function compileQuery(query: string): CompiledQuery {
  if (query.length > QUERY_MAX_CHARS) {
    return { error: `Query too long (max ${QUERY_MAX_CHARS} chars). Use a shorter regex.` };
  }
  let regex: RegExp;
  try {
    regex = new RegExp(query);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { error: `Invalid regex "${query}": ${detail}. Retry with a fixed pattern.` };
  }
  if (!isSafeRegex(query)) {
    return {
      error: `Regex "${query}" may backtrack catastrophically (nested/overlapping quantifiers). Rewrite it without overlapping repetition.`,
    };
  }
  return { regex };
}

/** What a search found: the runs with a matching field in list order, how many runs the worker
 *  had reached when it finished or was killed, and the timeout that stopped it (null if none). */
export interface SearchHits {
  matched: SubagentRun[];
  tested: number;
  timedOutAfterMs: number | null;
}

export type SearchOutcome = SearchHits | { error: string };

/** The text of a list filtered by `query`: a header naming the query and the count, the matching
 *  lines — or a line saying nothing matches — and, after a timeout, the note that ends the search. */
export function formatSearchList(query: string, runs: readonly SubagentRun[], hits: SearchHits): string {
  const note = hits.timedOutAfterMs === null ? [] : [timeoutNote(hits.timedOutAfterMs, hits.tested, runs.length)];
  const body =
    hits.matched.length === 0
      ? [`No subagents in this session match /${query}/.`]
      : [
          `Subagents in this session matching /${query}/ (${hits.matched.length} of ${runs.length}):`,
          ...hits.matched.map(listLine),
        ];
  return [...body, ...note].join("\n");
}

/** Test `regex` against every card field of `runs` in a worker thread. */
export async function searchRuns(
  runs: readonly SubagentRun[],
  regex: RegExp,
  timeoutMs: number,
): Promise<SearchOutcome> {
  const fields = runs.map(runCardFields);
  const firstFieldOf: number[] = [];
  const ownerOf: number[] = [];
  const inputs: string[] = [];
  fields.forEach((runFields, runIndex) => {
    firstFieldOf.push(inputs.length);
    for (const field of runFields) {
      inputs.push(field);
      ownerOf.push(runIndex);
    }
  });
  const outcome = await runRegexTests(regex, inputs, timeoutMs);
  if ("error" in outcome) return { error: outcome.error };
  const testedStrings = "testedCount" in outcome ? outcome.testedCount : inputs.length;
  const hit = new Set<number>();
  outcome.results.forEach((matches, i) => {
    const owner = ownerOf[i];
    if (matches && owner !== undefined) hit.add(owner);
  });
  return {
    matched: runs.filter((_, runIndex) => hit.has(runIndex)),
    tested: firstFieldOf.filter((first) => first < testedStrings).length,
    timedOutAfterMs: "testedCount" in outcome ? outcome.timedOutMs : null,
  };
}

/** The last line of a list whose query was killed at its timeout. */
export function timeoutNote(timedOutAfterMs: number, tested: number, total: number): string {
  const seconds = Math.round(timedOutAfterMs / MS_PER_SECOND);
  return `Search timed out after ${seconds}s — tested ${tested} of ${total} subagents before the kill. These are partial results; refine or narrow the query.`;
}
