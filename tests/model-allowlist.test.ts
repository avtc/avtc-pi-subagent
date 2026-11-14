// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import { describe, expect, it } from "vitest";
import { checkRequestedModel, computeAllowedModels, modelRef } from "../src/model-allowlist.js";

const AVAILABLE = ["zai/glm-5", "zai/glm-5-flash", "local/qwen", "other/qwen"];
const NO_PATTERNS: readonly string[] | undefined = undefined;
const NO_SCOPED: readonly string[] = [];

describe("computeAllowedModels", () => {
  it("uses the config patterns first, ignoring scoped models", () => {
    expect(computeAllowedModels(["local/qwen"], ["zai/glm-5"], AVAILABLE)).toEqual(["local/qwen"]);
  });

  it("expands globs against the available models in pattern order, without duplicates", () => {
    expect(computeAllowedModels(["local/*", "zai/*", "zai/glm-5"], NO_SCOPED, AVAILABLE)).toEqual([
      "local/qwen",
      "zai/glm-5",
      "zai/glm-5-flash",
    ]);
  });

  it("drops literal patterns for models without configured auth", () => {
    expect(computeAllowedModels(["zai/glm-5", "gone/model"], NO_SCOPED, AVAILABLE)).toEqual(["zai/glm-5"]);
  });

  it("treats a present empty key as an empty list (nothing selectable)", () => {
    expect(computeAllowedModels([], ["zai/glm-5"], AVAILABLE)).toEqual([]);
  });

  it("falls back to pi's scoped models when the key is absent", () => {
    expect(computeAllowedModels(NO_PATTERNS, ["zai/glm-5", "zai/glm-5"], AVAILABLE)).toEqual(["zai/glm-5"]);
  });

  it("returns null when neither source has models", () => {
    expect(computeAllowedModels(NO_PATTERNS, NO_SCOPED, AVAILABLE)).toBeNull();
  });
});

describe("checkRequestedModel", () => {
  it("accepts an exact provider/id from the list", () => {
    expect(checkRequestedModel("zai/glm-5", ["zai/glm-5"], AVAILABLE)).toEqual({ status: "ok", model: "zai/glm-5" });
  });

  it("rejects a model outside the list as not-allowed", () => {
    expect(checkRequestedModel("local/qwen", ["zai/glm-5"], AVAILABLE)).toEqual({ status: "not-allowed" });
  });

  it("without a list, accepts any available model and reports unknown otherwise", () => {
    expect(checkRequestedModel("local/qwen", null, AVAILABLE)).toEqual({ status: "ok", model: "local/qwen" });
    expect(checkRequestedModel("nope/x", null, AVAILABLE)).toEqual({ status: "unknown" });
  });

  it("normalizes a bare id that maps to exactly one entry", () => {
    expect(checkRequestedModel("glm-5-flash", null, AVAILABLE)).toEqual({ status: "ok", model: "zai/glm-5-flash" });
  });

  it("does not guess when a bare id is ambiguous", () => {
    expect(checkRequestedModel("qwen", null, AVAILABLE)).toEqual({ status: "unknown" });
  });

  it("keeps ids that contain a slash addressable by their full ref", () => {
    const refs = ["local//home/models/Qwen"];
    expect(checkRequestedModel("local//home/models/Qwen", null, refs)).toEqual({
      status: "ok",
      model: "local//home/models/Qwen",
    });
  });
});

describe("modelRef", () => {
  it("joins provider and id with a slash", () => {
    expect(modelRef({ provider: "zai", id: "glm-5" })).toBe("zai/glm-5");
  });
});
