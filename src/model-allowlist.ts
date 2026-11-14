// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

/**
 * The set of models the calling agent may request for a subagent.
 *
 * Source precedence (first present wins):
 *  1. the `agent-selectable-models` config key — `provider/id` literals or `*` globs, matched
 *     against the models that have configured auth;
 *  2. pi's `enabledModels`, which pi already resolves into the session's scoped models;
 *  3. no list — any available model may be requested.
 *
 * A requested model outside the set is not an error: the caller falls back to the regular
 * resolution and reports why the request was ignored.
 */

import { compileGlob, isGlob } from "./model-resolution.js";

/** Ordered `provider/id` refs the agent may request, or `null` when no list applies. */
export type AllowedModels = readonly string[] | null;

/** Outcome of checking an agent-requested model against the allowed set. */
export type RequestedModelCheck = { status: "ok"; model: string } | { status: "not-allowed" } | { status: "unknown" };

/** A model-like object exposing the `provider` and `id` pi uses to address it. */
interface ModelLike {
  provider: string;
  id: string;
}

/** `provider/id` reference for a model (the form `--model` and the config keys use). */
export function modelRef(model: ModelLike): string {
  return `${model.provider}/${model.id}`;
}

/**
 * Build the allowed set. `patterns` is the `agent-selectable-models` value (`undefined` when the
 * key is absent); `scopedRefs` are pi's resolved `enabledModels`; `availableRefs` are the models
 * with configured auth. Literal patterns for unavailable models are dropped.
 */
export function computeAllowedModels(
  patterns: readonly string[] | undefined,
  scopedRefs: readonly string[],
  availableRefs: readonly string[],
): AllowedModels {
  if (patterns) {
    const out: string[] = [];
    for (const pattern of patterns) {
      const re = isGlob(pattern) ? compileGlob(pattern) : null;
      for (const ref of availableRefs) {
        if (out.includes(ref)) continue;
        if (re ? re.test(ref) : pattern === ref) out.push(ref);
      }
    }
    return out;
  }
  if (scopedRefs.length > 0) return [...new Set(scopedRefs)];
  return null;
}

/**
 * Check an agent-requested model. Matches `provider/id` exactly, or a bare `id` that maps to
 * exactly one entry. Against a list the miss reason is `not-allowed`; without a list the request
 * is checked against the available models and a miss is `unknown`.
 */
export function checkRequestedModel(
  requested: string,
  allowed: AllowedModels,
  availableRefs: readonly string[],
): RequestedModelCheck {
  const pool = allowed ?? availableRefs;
  if (pool.includes(requested)) return { status: "ok", model: requested };
  if (!requested.includes("/")) {
    const byId = pool.filter((ref) => ref.slice(ref.indexOf("/") + 1) === requested);
    if (byId.length === 1) return { status: "ok", model: byId[0] };
  }
  return allowed ? { status: "not-allowed" } : { status: "unknown" };
}
