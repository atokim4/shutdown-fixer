/**
 * Adapter over llm-migration-studio's scanners (engines/llm-migration-studio, pinned in engines.lock.json).
 * The studio carries its own model tables. We use it as a second opinion: where it agrees with the registry
 * the finding gets `alsoFoundBy`, where it claims something the registry does not back we report a
 * Disagreement and never patch it.
 */
import { scanAnthropicFile } from "../../../engines/llm-migration-studio/src/scanner/scan-anthropic.ts";
import { scanOpenAIFile } from "../../../engines/llm-migration-studio/src/scanner/scan-openai.ts";
import { ruleForModel } from "../../registry/rules.ts";
import type { Disagreement, Finding, RepoFile } from "../types.ts";
import { lineStarts, lineText } from "../text.ts";

const ENGINE = "llm-migration-studio" as const;

/** Studio rule ids that name a model, and the studio rule for sampling params, mapped onto our registry. */
const MODEL_RULES = new Set(["ANT-JAN22-OPUS45", "ANT-MODEL-RETIRED-404", "OAI-MODEL-CUTOFF", "OAI-JAN06-SPEECH", "OAI-FEB26-WHISPER", "OAI-FT-SHUTDOWN"]);
const MAPPED: Record<string, string> = {
  "ANT-CLAUDE5-SAMPLING-400": "ANT-SAMPLING-400",
  "OAI-TRANSCRIBE-PARAMS": "OAI-TRANSCRIBE-RESPONSE-FORMAT",
  "OAI-SPEECH-ENDPOINT-SHUTDOWN": "OAI-2027-01-06-TTS",
};

export interface EngineResult {
  findings: Finding[];
  disagreements: Disagreement[];
  /** Studio findings we neither map nor contest (rules outside the registry, e.g. thinking-block shape). */
  unmapped: number;
}

export function scanWithLlmStudio(file: RepoFile): EngineResult {
  const raw = [...scanOpenAIFile(file.path, file.text).findings, ...scanAnthropicFile(file.path, file.text).findings];
  const starts = lineStarts(file.text);
  const out: EngineResult = { findings: [], disagreements: [], unmapped: 0 };
  for (const f of raw) {
    const snippet = lineText(file.text, starts, f.line).trim();
    if (MODEL_RULES.has(f.ruleId)) {
      const id = /'([^']+)'/.exec(f.title)?.[1] ?? "";
      const base = id.replace(/^ft:/, "").split(":")[0]!;
      const rule = ruleForModel(base);
      if (!rule) {
        out.disagreements.push({
          engine: ENGINE,
          engineRule: f.ruleId,
          file: file.path,
          line: f.line,
          claim: f.title,
          reason: `'${base}' is not retiring in the registry (primary vendor pages read 2026-12-19)`,
        });
        continue;
      }
      out.findings.push({
        ruleId: rule.id,
        file: file.path,
        line: f.line,
        column: lineText(file.text, starts, f.line).indexOf(base) + 1 || 1,
        match: base,
        snippet,
        confidence: "high",
        engine: ENGINE,
        engineRule: f.ruleId,
      });
      continue;
    }
    const mapped = MAPPED[f.ruleId];
    if (!mapped) {
      out.unmapped++;
      continue;
    }
    out.findings.push({
      ruleId: mapped,
      file: file.path,
      line: f.line,
      column: 1,
      match: f.ruleId,
      snippet,
      confidence: "medium",
      engine: ENGINE,
      engineRule: f.ruleId,
      note: f.title,
    });
  }
  return out;
}
