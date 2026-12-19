import { RULES, getRule } from "../registry/rules.ts";
import { scanWithLlmStudio } from "./engines/llm-studio.ts";
import { scanWithSfAuth } from "./engines/sf-auth.ts";
import { scanWithShopify, shopifyAppDirs } from "./engines/shopify.ts";
import { demoteReuse, servesOpenAiApi } from "./context.ts";
import { TEST_PATH, detectOwn } from "./own.ts";
import { lineStarts, lineText } from "./text.ts";
import type { EngineName, Finding, RepoFile, ScanReport } from "./types.ts";
import { walkRepo } from "./walk.ts";

const RANK = { high: 0, medium: 1, low: 2 } as const;
const known = new Set(RULES.map((r) => r.id));
/** How far apart an engine's line and an own finding's line may be and still be the same problem. */
const NEAR_LINES = 8;

/**
 * Merge findings from several detectors. Own detectors report exact columns; engines report lines.
 * An engine finding on the same rule, file and line as an own finding becomes `alsoFoundBy` on it;
 * otherwise it stays as its own finding (once per engine, rule, file and line).
 */
export function mergeFindings(all: Finding[]): Finding[] {
  const lineKey = (f: Finding) => `${f.ruleId}\u0000${f.file}\u0000${f.line}`;
  const own = new Map<string, Finding[]>();
  const kept: Finding[] = [];
  for (const f of all) {
    if (!known.has(f.ruleId)) throw new Error(`detector produced unknown rule ${f.ruleId}`);
    if (f.engine !== "own") continue;
    const copy = { ...f };
    kept.push(copy);
    own.set(lineKey(f), [...(own.get(lineKey(f)) ?? []), copy]);
  }
  const engineSeen = new Set<string>();
  for (const f of all) {
    if (f.engine === "own") continue;
    // engines report the call line; own detectors report the argument line a few lines below it
    const twins =
      own.get(lineKey(f)) ??
      kept.filter((g) => g.engine === "own" && g.ruleId === f.ruleId && g.file === f.file && Math.abs(g.line - f.line) <= NEAR_LINES).slice(0, 1);
    if (twins.length) {
      for (const t of twins) t.alsoFoundBy = [...new Set<EngineName>([...(t.alsoFoundBy ?? []), f.engine])];
      continue;
    }
    const k = `${f.engine}\u0000${lineKey(f)}`;
    if (engineSeen.has(k)) continue;
    engineSeen.add(k);
    kept.push({ ...f });
  }
  return kept.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.ruleId.localeCompare(b.ruleId));
}

/** Rules whose finding is a model id or a voice name: the ones a context can make deliberate. */
function isIdRule(f: Finding): boolean {
  return f.ruleId === "OAI-REALTIME-LEGACY-VOICE" || getRule(f.ruleId).kind === "model-retired";
}

/**
 * The studio engine flags temperature/top_p near any chat call. Keep its sampling findings only where they
 * can be a Claude request: not in tests (they assert request shapes), not in files that never name Claude,
 * and not where the "value" is a sentence (a schema description or an error message).
 */
export function keepEngineSampling(file: RepoFile, starts: number[], f: Finding): boolean {
  if (f.ruleId !== "ANT-SAMPLING-400") return true;
  if (TEST_PATH.test(file.path) || !/anthropic|claude/i.test(file.text)) return false;
  const line = lineText(file.text, starts, f.line);
  if (/(?:temperature|top_p|top_k|topP|topK)[^"'`]*["'`]?\s*[:=]\s*["'`][^"'`]*\s[^"'`]*["'`]/.test(line)) return false;
  if (/\b(?:Errorf|Fatalf|Sprintf|assert\w*|expect)\s*\(/.test(line)) return false;
  return true;
}

export interface ScanOptions {
  /** Skip the engines that spawn processes or parse whole projects (python helper, ts-morph). */
  textOnly?: boolean;
  minConfidence?: "high" | "medium" | "low";
}

export function scanFiles(files: RepoFile[]): Omit<ScanReport, "root" | "filesScanned"> {
  const findings: Finding[] = [];
  const report: Omit<ScanReport, "root" | "filesScanned"> = { findings: [], disagreements: [], errors: [] };
  const repo = { servesOpenAiApi: servesOpenAiApi(files) };
  for (const file of files) {
    const starts = lineStarts(file.text);
    const own = detectOwn(file);
    try {
      const studio = scanWithLlmStudio(file);
      findings.push(...demoteReuse(file, starts, [...own, ...studio.findings.filter((f) => keepEngineSampling(file, starts, f))], isIdRule, repo));
      report.disagreements.push(...studio.disagreements);
    } catch (e) {
      findings.push(...demoteReuse(file, starts, own, isIdRule, repo));
      report.errors.push({ engine: "llm-migration-studio", file: file.path, error: (e as Error).message });
    }
  }
  report.findings = findings;
  return report;
}

export async function scanRepo(root: string, opts: ScanOptions = {}): Promise<ScanReport> {
  const walked = await walkRepo(root);
  const partial = scanFiles(walked.files);
  const findings = partial.findings;
  const errors = [...partial.errors];
  if (!opts.textOnly) {
    try {
      const sf = await scanWithSfAuth(root);
      findings.push(...sf.findings);
      errors.push(...sf.errors.map((e) => ({ engine: "sf-auth-cutover" as const, ...e })));
    } catch (e) {
      errors.push({ engine: "sf-auth-cutover", error: (e as Error).message });
    }
    const apps = shopifyAppDirs(root, walked.packageJsons);
    if (apps.length) {
      const shop = scanWithShopify(root, apps);
      findings.push(...shop.findings);
      errors.push(...shop.errors.map((e) => ({ engine: "shopify-token-codemod" as const, ...e })));
    }
  }
  const min = RANK[opts.minConfidence ?? "low"];
  return {
    root,
    filesScanned: walked.files.length,
    findings: mergeFindings(findings).filter((f) => RANK[f.confidence] <= min),
    disagreements: partial.disagreements,
    errors,
  };
}
