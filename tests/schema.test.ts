// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import { describe, expect, it } from "vitest";
import { SUBAGENT_SCHEMA } from "../src/schema.js";

function setting(id: string) {
  const s = SUBAGENT_SCHEMA.settings.find((x) => x.id === id);
  if (!s) throw new Error(`setting ${id} missing from schema`);
  return s;
}

describe("subagent settings schema", () => {
  it("modelOverride defaults to agent-first with the three closed presets", () => {
    const s = setting("modelOverride");
    expect(s.type).toBe("string");
    expect(s.defaultValue).toBe("agent-first");
    const presets = s.presets;
    if (!Array.isArray(presets)) throw new Error("modelOverride presets must be a static list");
    expect(presets.map((p) => (Array.isArray(p) ? p[1] : p))).toEqual(["off", "config-first", "agent-first"]);
  });

  it("backgroundSubagents is a boolean defaulting to on", () => {
    const s = setting("backgroundSubagents");
    expect(s.type).toBe("boolean");
    expect(s.defaultValue).toBe(true);
  });

  it("every setting is shown in the Subagents tab", () => {
    const tabIds = SUBAGENT_SCHEMA.tabs?.flatMap((t) => t.settingIds) ?? [];
    expect(new Set(tabIds)).toEqual(new Set(SUBAGENT_SCHEMA.settings.map((s) => s.id)));
  });
});
