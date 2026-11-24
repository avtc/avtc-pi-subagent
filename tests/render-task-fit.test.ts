// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The header line of a run shrinks its task until the line fits. The search must land on the same
// prefix as dropping one character at a time would, while measuring only a handful of prefixes.

import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { longestFittingPrefix } from "../src/rendering.js";

/** Dropping one character at a time — the reference the halving search must agree with. */
function shrinkUntilFits(text: string, fits: (candidate: string) => boolean): string {
  let candidate = text;
  while (!fits(candidate) && candidate.length > 1) candidate = candidate.slice(0, -1);
  return candidate;
}

const LINE_START = "\x1b[2m● ";
const LINE_END = " · zai-proxy/glm-5.3 · 12.3k tokens\x1b[22m";

/** A seeded PRNG so the randomized cases are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SAMPLES: [string, string][] = [
  ["plain task", "Review the panel render path and report where the time goes"],
  [
    "a task wider than any line",
    "Implement the feature, then write tests for every module you touched and update the docs",
  ],
  ["CJK and fullwidth", "検査する漢字とひらがなＡＢＣ１２３"],
  ["emoji and family sequence", "ship 🚢 👨‍👩‍👦‍👧 today 🇷🇺 🇺🇸"],
  ["combining marks", "café naı̈ve क़ षि क्षि"],
  ["keycap and emoji presentation", "1️⃣ ☺️ ©️ ✔"],
  ["emoji followed by a text selector", "©️\u{FE0E} and ☺"],
  ["tabs", "a\tb\tc\td"],
  ["escape sequences", "\x1b[31mred\x1b[0m and \x1b]8;;https://x\x07link\x1b]8;;\x07"],
  ["a cut escape", `${"x".repeat(30)}\x1b[3`],
  ["lone surrogates", "a\uD83Db"],
  ["single wide character", "糖"],
  ["single character", "x"],
];

describe("longestFittingPrefix", () => {
  it("keeps text that fits and cuts longer text to the longest prefix that fits", () => {
    const fits = (candidate: string): boolean => candidate.length <= 10;
    expect(longestFittingPrefix("short", fits)).toBe("short");
    expect(longestFittingPrefix("exactly-10", fits)).toBe("exactly-10");
    expect(longestFittingPrefix("a task that is too long to show", fits)).toBe("a task tha");
  });

  it("returns the first character when even that does not fit", () => {
    const fits = (): boolean => false;
    expect(longestFittingPrefix("nothing fits", fits)).toBe("n");
    expect(longestFittingPrefix("x", fits)).toBe("x");
  });

  it("measures a handful of prefixes instead of one per character", () => {
    const text = "x".repeat(4000);
    let calls = 0;
    const fits = (candidate: string): boolean => {
      calls += 1;
      return candidate.length <= 60;
    };
    expect(longestFittingPrefix(text, fits)).toBe("x".repeat(60));
    // the full text, then one probe per halving of a 4000-long range, plus one when the range closes
    expect(calls).toBeLessThanOrEqual(14);
  });

  it.each(SAMPLES)("agrees with the one-character-at-a-time shrink: %s", (_name, text) => {
    const widths = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 1000];
    for (const width of widths) {
      const fits = (candidate: string): boolean => visibleWidth(`${LINE_START}${candidate}${LINE_END}`) <= width;
      expect(longestFittingPrefix(text, fits), `width ${width}`).toBe(shrinkUntilFits(text, fits));
    }
  });

  it("agrees with the one-character-at-a-time shrink on random text of mixed scripts", () => {
    const alphabet = [
      "a",
      "Z",
      "9",
      " ",
      "·",
      "…",
      "糖",
      "ん",
      "Ａ",
      "é",
      "e\u0301",
      " क",
      "\u093e",
      "😀",
      "\u200d",
      "🇷",
      "☺",
      "\ufe0f",
      "\ufe0e",
      "\t",
      "\x1b[2m",
      "\x1b[0m",
      "\x07",
    ];
    const rand = rng(20261124);
    for (let round = 0; round < 300; round++) {
      const length = 1 + Math.floor(rand() * 24);
      let text = "";
      for (let i = 0; i < length; i++) text += alphabet[Math.floor(rand() * alphabet.length)];
      const width = 1 + Math.floor(rand() * 60);
      const fits = (candidate: string): boolean => visibleWidth(`${LINE_START}${candidate}${LINE_END}`) <= width;
      expect(longestFittingPrefix(text, fits), `${JSON.stringify(text)} at width ${width}`).toBe(
        shrinkUntilFits(text, fits),
      );
    }
  });
});
