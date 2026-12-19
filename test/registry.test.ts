import { describe, expect, it } from "vitest";
import { RULES, daysLeft, getRule, ruleForModel } from "../src/registry/rules.ts";

describe("rule registry", () => {
  it("has unique rule ids", () => {
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length);
  });

  it.each(RULES.map((r) => [r.id, r] as const))("%s carries a dated https source and a quote", (_id, rule) => {
    expect(rule.source.url).toMatch(/^https:\/\//);
    expect(rule.source.fetched).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number.isNaN(Date.parse(rule.source.fetched))).toBe(false);
    expect(rule.source.quote.length).toBeGreaterThan(20);
    expect(rule.ids.length).toBeGreaterThan(0);
    if (rule.shutdown === null) expect(rule.dateNote).toBeTruthy();
    else expect(rule.shutdown).toMatch(/^20(26|27)-\d{2}-\d{2}$/);
  });

  it("puts every model id in exactly one rule", () => {
    const ids = RULES.filter((r) => r.kind === "model-retired").flatMap((r) => [...r.ids]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("never names a retiring model as a replacement", () => {
    for (const rule of RULES) {
      if (rule.kind !== "model-retired" || !rule.replacement) continue;
      expect(ruleForModel(rule.replacement), `${rule.id} -> ${rule.replacement}`).toBeUndefined();
    }
  });

  it.each([
    ["claude-opus-4-5", "ANT-2027-01-22-OPUS45"],
    ["claude-opus-4-5-20251101", "ANT-2027-01-22-OPUS45"],
    ["anthropic/claude-opus-4-5", "ANT-2027-01-22-OPUS45"],
    ["anthropic.claude-sonnet-4-5", "ANT-2026-11-30-SONNET45"],
    ["openai/gpt-4o", "OAI-2027-01-14-GPT4O"],
    ["openrouter/openai/gpt-4o-mini", "OAI-2027-01-14-GPT4O"],
    ["openai:whisper-1", "OAI-2027-02-26-TRANSCRIBE"],
    ["  TTS-1  ", "OAI-2027-01-06-TTS"],
    ["o3", "OAI-2026-12-11-GPT5"],
    ["us.anthropic.claude-opus-4-5-20251101-v1:0", "ANT-2027-01-22-OPUS45"],
    ["anthropic.claude-sonnet-4-5-20250929-v1:0", "ANT-2026-11-30-SONNET45"],
    ["claude-opus-4-5@20251101", "ANT-2027-01-22-OPUS45"],
    ["claude-3-5-haiku@20241022", "ANT-RETIRED-EARLIER"],
  ])("maps %s to %s", (model, rule) => {
    expect(ruleForModel(model)?.id).toBe(rule);
  });

  it.each(["claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-opus-4-6", "gpt-6-luna", "gpt-transcribe", "gpt-4o-mini-tts-x", "gpt-5.1"])(
    "does not flag %s (active on the vendor page read 2026-12-19)",
    (model) => {
      expect(ruleForModel(model)).toBeUndefined();
    },
  );

  it("counts days to shutdown, negative once it passed", () => {
    expect(daysLeft(getRule("ANT-2027-01-22-OPUS45"), "2026-12-19")).toBe(34);
    expect(daysLeft(getRule("OAI-2027-01-06-TTS"), "2027-01-06")).toBe(0);
    expect(daysLeft(getRule("ANT-2026-11-30-SONNET45"), "2026-12-19")).toBe(-19);
    expect(daysLeft(getRule("SF-SUMMER27-SOAP-LOGIN"), "2026-12-19")).toBeNull();
  });

  it("throws on an unknown rule id", () => {
    expect(() => getRule("NOPE")).toThrow(/unknown rule/);
  });

  it("keeps the gpt-4o-mini-transcribe-2025-03-20 replacement off the Feb 26 list", () => {
    const rule = getRule("OAI-2027-01-20-MINI-TRANSCRIBE-0320");
    expect(rule.replacement).toBe("gpt-transcribe");
    expect(rule.caveat).toMatch(/2027-02-26/);
  });
});
