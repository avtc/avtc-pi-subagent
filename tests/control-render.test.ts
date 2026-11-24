// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Tests for how `subagent_control` calls and results are drawn: a one-line call that grows
// into the full message when expanded, and a result that collapses long lists behind a hint.

import { type Component, Container, Text } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderControlCall, renderControlResult } from "../src/control-render.js";
import { _resetRunRegistry, createCall } from "../src/run-registry.js";
import type { ThemeLike } from "../src/types.js";
import { collectText } from "./test-helpers.js";

const COLLAPSED = false;
const EXPANDED = true;
const LONG = 100;
const NAME = "<toolTitle><b>subagent_control</b></toolTitle>";
const HINT = "(Ctrl+O to expand)";

/** A theme that records every color and bold span, so the styling is asserted too. */
const theme: ThemeLike = {
  fg: (color, text) => `<${color}>${text}</${color}>`,
  bold: (text) => `<b>${text}</b>`,
};
const dim = (text: string): string => `<dim>${text}</dim>`;

/** The lines a component draws, each as the theme marked it. */
const linesOf = (component: Component): string[] =>
  component instanceof Text
    ? (component as unknown as { text: string }).text.split("\n")
    : collectText(component as unknown as { children: Array<{ text?: string }> }).flatMap((text) => text.split("\n"));

const result = (text: string, extra: { isError?: boolean; details?: unknown } = {}) => ({
  content: [{ type: "text", text }],
  ...extra,
});

const numbered = (count: number): string => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n");

describe("renderControlCall", () => {
  it("shows only the name until the action has streamed in", () => {
    expect(linesOf(renderControlCall({}, theme, COLLAPSED))).toEqual([NAME]);
    expect(linesOf(renderControlCall({ action: "ste" }, theme, EXPANDED))).toEqual([NAME]);
    expect(linesOf(renderControlCall({ id: "s1", message: "x" }, theme, COLLAPSED))).toEqual([NAME]);
  });

  it("names the action, and the query for list", () => {
    expect(linesOf(renderControlCall({ action: "list" }, theme, COLLAPSED))).toEqual([`${NAME} ${dim("list")}`]);
    expect(linesOf(renderControlCall({ action: "list", query: "" }, theme, EXPANDED))).toEqual([
      `${NAME} ${dim("list")}`,
    ]);
    expect(linesOf(renderControlCall({ action: "list", query: "timeout" }, theme, COLLAPSED))).toEqual([
      `${NAME} ${dim("list /timeout/")}`,
    ]);
  });

  it("cuts a long query when collapsed and shows it whole when expanded", () => {
    const query = "x".repeat(LONG);
    const call = { action: "list", query };
    expect(linesOf(renderControlCall(call, theme, COLLAPSED))).toEqual([`${NAME} ${dim(`list /${"x".repeat(80)}…/`)}`]);
    expect(linesOf(renderControlCall(call, theme, EXPANDED))).toEqual([`${NAME} ${dim(`list /${query}/`)}`]);
  });

  it("puts the message after the id for steer and continue", () => {
    expect(linesOf(renderControlCall({ action: "steer", id: "s1" }, theme, COLLAPSED))).toEqual([
      `${NAME} ${dim("steer s1")}`,
    ]);
    const steer = { action: "steer", id: "s1", message: "focus on tests" };
    expect(linesOf(renderControlCall(steer, theme, COLLAPSED))).toEqual([`${NAME} ${dim("steer s1: focus on tests")}`]);
    expect(linesOf(renderControlCall(steer, theme, EXPANDED))).toEqual([`${NAME} ${dim("steer s1: focus on tests")}`]);
    expect(
      linesOf(renderControlCall({ action: "continue", id: "s1", message: "Now add tests." }, theme, COLLAPSED)),
    ).toEqual([`${NAME} ${dim("continue s1: Now add tests.")}`]);
  });

  it("keeps the first line of a multi-line message when collapsed, marking what is hidden", () => {
    const message = "\n\n  focus on tests  \nsecond line\n\nthird\n";
    expect(linesOf(renderControlCall({ action: "steer", id: "s1", message }, theme, COLLAPSED))).toEqual([
      `${NAME} ${dim("steer s1: focus on tests…")}`,
    ]);
  });

  it("shows the whole message below the call line when expanded", () => {
    const message = "\n\n  focus on tests  \nsecond line\n\nthird\n";
    expect(linesOf(renderControlCall({ action: "steer", id: "s1", message }, theme, EXPANDED))).toEqual([
      `${NAME} ${dim("steer s1: focus on tests")}`,
      dim("  second line"),
      dim("  "),
      dim("  third"),
    ]);
  });

  it("cuts a long first line when collapsed and shows it whole when expanded", () => {
    const message = `${"y".repeat(LONG)}\nmore`;
    const call = { action: "steer", id: "s1", message };
    expect(linesOf(renderControlCall(call, theme, COLLAPSED))).toEqual([
      `${NAME} ${dim(`steer s1: ${"y".repeat(80)}…`)}`,
    ]);
    expect(linesOf(renderControlCall(call, theme, EXPANDED))).toEqual([
      `${NAME} ${dim(`steer s1: ${"y".repeat(LONG)}`)}`,
      dim("  more"),
    ]);
  });

  describe("stop", () => {
    beforeEach(() => _resetRunRegistry());
    afterEach(() => _resetRunRegistry());

    it("names the subagent, or the call when the id is one", () => {
      expect(linesOf(renderControlCall({ action: "stop", id: "s2" }, theme, COLLAPSED))).toEqual([
        `${NAME} ${dim("stop s2")}`,
      ]);
      createCall("single", false);
      expect(linesOf(renderControlCall({ action: "stop", id: "c1" }, theme, EXPANDED))).toEqual([
        `${NAME} ${dim("stop call c1")}`,
      ]);
    });
  });
});

describe("renderControlResult", () => {
  it("shows a result that fits in full, with or without the hint", () => {
    expect(
      linesOf(
        renderControlResult(
          result("Message sent to s1; it applies at the subagent's next turn boundary."),
          COLLAPSED,
          theme,
        ),
      ),
    ).toEqual(["Message sent to s1; it applies at the subagent's next turn boundary."]);
    expect(linesOf(renderControlResult(result(numbered(12)), COLLAPSED, theme))).toEqual(numbered(12).split("\n"));
  });

  it("collapses a longer result to twelve lines plus the expand hint", () => {
    const component = renderControlResult(result(numbered(13)), COLLAPSED, theme);
    expect(component).toBeInstanceOf(Container);
    expect(linesOf(component)).toEqual([...numbered(12).split("\n"), `<muted>${HINT}</muted>`]);
  });

  it("shows the whole result once expanded, without the hint", () => {
    const component = renderControlResult(result(numbered(40)), EXPANDED, theme);
    expect(component).toBeInstanceOf(Text);
    expect(linesOf(component)).toEqual(numbered(40).split("\n"));
  });

  it("never collapses an error", () => {
    const text = numbered(20);
    const component = renderControlResult(result(text, { isError: true }), COLLAPSED, theme);
    expect(component).toBeInstanceOf(Text);
    expect(linesOf(component)).toEqual(text.split("\n"));
  });

  it("leaves the background-call line to the shared renderer", () => {
    const component = renderControlResult(
      result("", {
        details: { background: { callId: "c1", runs: [{ id: "s1", agent: "worker", model: "(pi default)" }] } },
      }),
      COLLAPSED,
      theme,
    );
    expect(linesOf(component)[0]).toBe(
      `${"<toolTitle><b>Background call c1</b></toolTitle>"} · ${dim("1 subagent · report will follow")}`,
    );
  });
});
