import { describe, expect, it } from "vitest";
import { enclosingCall, findQuotedTokens, insideQuotesOnLine, isCommentLine, lineStarts, lineText, position } from "../src/detect/text.ts";

describe("findQuotedTokens", () => {
  it.each([
    [`model = "gpt-4o"`, "gpt-4o", 1],
    [`model = 'gpt-4o'`, "gpt-4o", 1],
    ["model: `gpt-4o`", "gpt-4o", 1],
    [`"gpt-4o-mini"`, "gpt-4o", 0],
    [`"openai/gpt-4o"`, "gpt-4o", 1],
    [`"anthropic.claude-opus-4-5-20251101-v1:0"`, "claude-opus-4-5-20251101", 1],
    [`"claude-opus-4-5@20251101"`, "claude-opus-4-5", 1],
    [`"claude-opus-4-5-20251101"`, "claude-opus-4-5", 0],
    [`gpt-4o is great`, "gpt-4o", 0],
    [`model: gpt-4o`, "gpt-4o", 1],
    [`MODEL=gpt-4o`, "gpt-4o", 1],
    [`  - gpt-4o`, "gpt-4o", 1],
    [`foo.gpt-4o = 1`, "gpt-4o", 0],
    [`"gpt-5.1"`, "gpt-5", 0],
    [`["o3", "o3-mini"]`, "o3", 1],
  ])("%s / %s -> %i hits", (text, needle, hits) => {
    expect(findQuotedTokens(text, needle)).toHaveLength(hits);
  });

  it("returns the offset of the id itself", () => {
    const text = `x = "openai/gpt-4o"`;
    const [at] = findQuotedTokens(text, "gpt-4o");
    expect(text.slice(at!, at! + 6)).toBe("gpt-4o");
  });
});

describe("insideQuotesOnLine", () => {
  it("handles escaped quotes", () => {
    const text = `s = "a \\" gpt-4o"`;
    expect(insideQuotesOnLine(text, text.indexOf("gpt"))).toBe(true);
  });
  it("is false after the string closed", () => {
    const text = `s = "a" + gpt`;
    expect(insideQuotesOnLine(text, text.indexOf("gpt"))).toBe(false);
  });
});

describe("positions", () => {
  const text = "a\nbc\n\ndef";
  const starts = lineStarts(text);
  it.each([
    [0, 1, 1],
    [2, 2, 1],
    [3, 2, 2],
    [5, 3, 1],
    [8, 4, 3],
  ])("offset %i -> line %i col %i", (offset, line, column) => {
    expect(position(starts, offset)).toEqual({ line, column });
  });
  it("reads a line without its newline", () => {
    expect(lineText("x\r\ny", lineStarts("x\r\ny"), 1)).toBe("x");
    expect(lineText(text, starts, 4)).toBe("def");
  });
});

describe("isCommentLine", () => {
  it.each([
    ["// x", true],
    ["  # x", true],
    [" * x", true],
    ["/* x", true],
    ["<!-- x", true],
    ["-- x", true],
    ["#!/usr/bin/env node", false],
    ["x = 1 # trailing", false],
    ["const a = 1", false],
  ])("%s -> %s", (line, expected) => {
    expect(isCommentLine(line)).toBe(expected);
  });
});

describe("enclosingCall", () => {
  it("finds the call around an argument, across lines and nested objects", () => {
    const text = `client.messages.create({\n  model: "m",\n  metadata: { a: 1 },\n  temperature: 0.2,\n})\nother(1)`;
    const r = enclosingCall(text, text.indexOf("temperature"));
    expect(text.slice(r.start, r.end)).toContain("temperature");
    expect(text.slice(r.start, r.end)).not.toContain("other");
    expect(text[r.start]).toBe("{");
  });
  it("falls back to a window when there is no bracket", () => {
    const r = enclosingCall("plain text temperature", 12);
    expect(r.start).toBe(0);
  });
});
