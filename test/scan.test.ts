import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeFindings, scanRepo } from "../src/detect/scan.ts";
import type { Finding } from "../src/detect/types.ts";

const POLY = join(import.meta.dirname, "fixtures/repos/polyglot");

const f = (over: Partial<Finding>): Finding => ({
  ruleId: "OAI-2027-01-14-GPT4O",
  file: "a.ts",
  line: 1,
  column: 1,
  match: "gpt-4o",
  snippet: "",
  confidence: "high",
  engine: "own",
  ...over,
});

describe("mergeFindings", () => {
  it("folds an engine finding on the same line into the own finding", () => {
    const out = mergeFindings([f({}), f({ engine: "llm-migration-studio", column: 9 })]);
    expect(out).toHaveLength(1);
    expect(out[0]!.alsoFoundBy).toEqual(["llm-migration-studio"]);
  });

  it("folds an engine call-line finding into an own argument finding a few lines down", () => {
    const out = mergeFindings([f({ ruleId: "ANT-SAMPLING-400", line: 9 }), f({ ruleId: "ANT-SAMPLING-400", line: 6, engine: "llm-migration-studio" })]);
    expect(out).toHaveLength(1);
  });

  it("keeps an engine finding nobody else saw, once", () => {
    const e = f({ engine: "sf-auth-cutover", ruleId: "SF-2027-02-20-PASSWORD-OAUTH" });
    expect(mergeFindings([e, { ...e }])).toHaveLength(1);
  });

  it("keeps two ids on one line apart", () => {
    expect(mergeFindings([f({ column: 3 }), f({ column: 20 })])).toHaveLength(2);
  });

  it("refuses rules the registry does not know", () => {
    expect(() => mergeFindings([f({ ruleId: "MADE-UP" })])).toThrow(/unknown rule/);
  });
});

describe("scanRepo on the polyglot fixture", async () => {
  const report = await scanRepo(POLY);
  const at = (file: string, line: number) => report.findings.filter((x) => x.file === file && x.line === line);

  it("scans every text file and reports no engine errors", () => {
    expect(report.filesScanned).toBe(10);
    expect(report.errors).toEqual([]);
    expect(report.disagreements).toEqual([]);
  });

  it.each([
    ["src/summarize.ts", 7, "ANT-2027-01-22-OPUS45"],
    ["src/summarize.ts", 9, "ANT-SAMPLING-400"],
    ["app/tts.py", 9, "OAI-REALTIME-LEGACY-VOICE"],
    ["app/tts.py", 10, "OAI-2027-01-06-TTS"],
    ["app/stt.py", 9, "OAI-2027-02-26-TRANSCRIBE"],
    ["app/stt.py", 11, "OAI-TRANSCRIBE-LANGUAGES"],
    ["app/stt.py", 12, "OAI-TRANSCRIBE-RESPONSE-FORMAT"],
    ["svc/chat.go", 3, "OAI-2027-01-14-GPT4O"],
    ["svc/chat.go", 10, "OAI-2027-01-14-GPT4O"],
    ["crates/stt/src/lib.rs", 2, "OAI-2027-02-26-TRANSCRIBE"],
    ["config.yaml", 3, "OAI-2027-01-14-GPT4O"],
    ["config.yaml", 4, "ANT-2026-11-30-SONNET45"],
    ["sf/login.js", 7, "SF-2027-02-20-PASSWORD-OAUTH"],
  ])("%s:%i has %s", (file, line, rule) => {
    expect(at(file, line).map((x) => x.ruleId)).toContain(rule);
  });

  it("confirms with a second engine where the engines overlap", () => {
    expect(at("src/summarize.ts", 7)[0]!.alsoFoundBy).toContain("llm-migration-studio");
    expect(at("app/tts.py", 9)[0]!.alsoFoundBy).toContain("speech-bridge");
  });

  it("finds all three retiring presets on one Rust line", () => {
    expect(at("crates/stt/src/lib.rs", 2)).toHaveLength(3);
  });

  it("does not report the replacements in safe.ts", () => {
    const safe = report.findings.filter((x) => x.file === "src/safe.ts");
    expect(safe).toHaveLength(1);
    expect(safe[0]).toMatchObject({ line: 3, confidence: "low" });
    expect(safe[0]!.edit).toBeUndefined();
  });

  it("filters by confidence", async () => {
    const high = await scanRepo(POLY, { minConfidence: "high" });
    expect(high.findings.every((x) => x.confidence === "high")).toBe(true);
    expect(high.findings.length).toBeLessThan(report.findings.length);
  });

  it("text-only mode skips the process/AST engines", async () => {
    const text = await scanRepo(POLY, { textOnly: true });
    expect(text.findings.some((x) => x.engine === "sf-auth-cutover")).toBe(false);
  });
});
