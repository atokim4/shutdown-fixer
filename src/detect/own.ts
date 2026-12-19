/**
 * Detectors the engines don't have. All of them are text-level and language-agnostic on purpose:
 * the golden set has Python, TypeScript, Go and Rust repos, and the same model id is a string in all of them.
 */
import { DEFAULT_VOICE_MAP } from "../../engines/speech-bridge/src/voices.ts";
import { RULES, getRule } from "../registry/rules.ts";
import type { Confidence, Finding, RepoFile } from "./types.ts";
import { enclosingCall, findQuotedTokens, isCommentLine, lineStarts, lineText, position } from "./text.ts";

const DOC_EXT = /\.(?:md|mdx|rst|txt|adoc)$/i;
export const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|spec|e2e|fixtures?)\/|\.(?:test|spec)\.[a-z]+$|_test\.(?:go|py)$|(?:^|\/)test_[^/]+\.py$/i;
const AWARE = /deprecat|retire|shut ?down|sunset|end[- ]of[- ]life|\beol\b|legacy|no longer|removed/i;

function confidenceFor(path: string, line: string): Confidence {
  // tests pin old ids on purpose (mocks, fixtures); they are where the proof goes, not what gets patched
  if (DOC_EXT.test(path) || AWARE.test(line) || TEST_PATH.test(path)) return "low";
  return "high";
}

function base(file: RepoFile, starts: number[], at: number, match: string) {
  const { line, column } = position(starts, at);
  return { file: file.path, line, column, match, snippet: lineText(file.text, starts, line).trim() };
}

/** Retired / retiring model ids anywhere a string can hold them. */
export function detectModelIds(file: RepoFile): Finding[] {
  const out: Finding[] = [];
  const starts = lineStarts(file.text);
  // longest ids first so a dated id claims its offset before the bare alias could
  const ids = RULES.filter((r) => r.kind === "model-retired")
    .flatMap((r) => r.ids.map((id) => ({ id, rule: r })))
    .sort((a, b) => b.id.length - a.id.length);
  const taken = new Set<number>();
  for (const { id, rule } of ids) {
    for (const at of findQuotedTokens(file.text, id)) {
      if (taken.has(at)) continue;
      taken.add(at);
      const b = base(file, starts, at, id);
      const line = lineText(file.text, starts, b.line);
      if (isCommentLine(line) && !DOC_EXT.test(file.path)) continue;
      const before = file.text[at - 1];
      const after = file.text.slice(at + id.length, at + id.length + 3);
      // short ids (o1, o3) are words in prose and CSS classes: only a whole literal, openai/o3, KEY=o3 or key: o3 counts
      if (id.length <= 3 && !/["'`/=]/.test(before ?? "") && !/:\s$/.test(file.text.slice(at - 2, at))) continue;
      // Bedrock (anthropic.x-v1:0) and Vertex (x@date) ids are named differently on those platforms: flag, don't rewrite
      const platformId = before === "." || after.startsWith("-v") || after.startsWith("@");
      const confidence = confidenceFor(file.path, line);
      const fineTuned = file.text.slice(Math.max(0, at - 3), at) === "ft:";
      const finding: Finding = { ruleId: rule.id, ...b, confidence, engine: "own" };
      if (fineTuned) finding.note = "fine-tuned model: it shuts down with its base model and cannot be moved by renaming";
      if (rule.noIdSwap) finding.note = `${rule.replacement} is on a different API; the call itself has to change, not just the id`;
      if (rule.replacement && !rule.noIdSwap && !platformId && !fineTuned && confidence !== "low") {
        finding.edit = { start: at, end: at + id.length, replacement: rule.replacement };
      }
      if (platformId) finding.note = "platform-specific id (Bedrock/Vertex): check that platform's own retirement table";
      out.push(finding);
    }
  }
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}

const CLAUDE_CALL = /\bmessages\s*\.\s*(?:create|stream|parse|count_tokens|countTokens)\s*\(|\bChatAnthropic\s*\(|\bAnthropicVertex\s*\(|\bAnthropicBedrock\s*\(|\banthropic\s*\(\s*["'`]|\bcreateAnthropic\s*\(/g;
/** An object / kwargs that names a Claude model: a raw HTTP body, a LiteLLM call, a config dict. */
const CLAUDE_MODEL_ARG = /(?<![\w-])["']?model["']?\s*[:=]\s*["'`](?:anthropic[./]|claude\/)?claude-/g;
const SAMPLING_KEY = /(?<![\w.-])["']?(temperature|top_p|top_k|topP|topK)["']?\s*\]?\s*(?:=(?!=)|:(?!:))/g;

/** temperature/top_p/top_k inside a Claude call when the file targets a model that rejects them. */
export function detectClaudeSampling(file: RepoFile): Finding[] {
  if (DOC_EXT.test(file.path)) return [];
  const text = file.text;
  // only files that talk to Claude at all
  if (!/anthropic|claude/i.test(text)) return [];
  const out: Finding[] = [];
  const starts = lineStarts(text);
  const seen = new Set<number>();
  const regions = [
    ...[...text.matchAll(CLAUDE_CALL)].map((c) => enclosingCall(text, c.index + c[0].length - 1)),
    ...[...text.matchAll(CLAUDE_MODEL_ARG)].map((m) => enclosingCall(text, m.index)),
  ];
  for (const region of regions) {
    const body = text.slice(region.start, region.end);
    for (const m of body.matchAll(SAMPLING_KEY)) {
      const at = region.start + m.index + m[0].indexOf(m[1]!);
      if (seen.has(at)) continue;
      seen.add(at);
      const b = base(file, starts, at, m[1]!);
      const line = lineText(text, starts, b.line);
      if (isCommentLine(line)) continue;
      const f: Finding = { ruleId: "ANT-SAMPLING-400", ...b, confidence: TEST_PATH.test(file.path) ? "medium" : "high", engine: "own" };
      // a line that holds only this one argument can be dropped safely
      if (/^\s*["']?(?:temperature|top_p|top_k|topP|topK)["']?\s*[:=]\s*[^,;(){}]+,?\s*(?:#.*|\/\/.*)?$/.test(line)) {
        const lineStart = starts[b.line - 1]!;
        const next = starts[b.line] ?? text.length;
        f.edit = { start: lineStart, end: next, replacement: "" };
      } else {
        f.note = "drop this argument (or send it only to models older than Claude 4.7)";
      }
      out.push(f);
    }
  }
  return out;
}

const VOICE_CONTEXT = /realtime|\btts\b|tts-1|audio\.speech|audio\/speech|text.to.speech|speech|voice/i;
const LEGACY_VOICES = getRule("OAI-REALTIME-LEGACY-VOICE").ids;

/** fable / nova / onyx in code that ends up on the Realtime path after Jan 6. */
export function detectLegacyVoices(file: RepoFile): Finding[] {
  if (!VOICE_CONTEXT.test(file.text)) return [];
  const realtime = /realtime|gpt-realtime|session\.update/i.test(file.text);
  const out: Finding[] = [];
  const starts = lineStarts(file.text);
  for (const voice of LEGACY_VOICES) {
    const re = new RegExp(`(["'\`])${voice}\\1`, "g");
    for (const m of file.text.matchAll(re)) {
      const at = m.index + 1;
      const b = base(file, starts, at, voice);
      const line = lineText(file.text, starts, b.line);
      if (isCommentLine(line) && !DOC_EXT.test(file.path)) continue;
      const confidence: Confidence = DOC_EXT.test(file.path) ? "low" : realtime ? "high" : "medium";
      const replacement = DEFAULT_VOICE_MAP[voice] ?? "alloy";
      out.push({
        ruleId: "OAI-REALTIME-LEGACY-VOICE",
        ...b,
        confidence,
        engine: "own",
        alsoFoundBy: ["speech-bridge"],
        ...(confidence === "low" ? {} : { edit: { start: at, end: at + voice.length, replacement } }),
        note: `Realtime has no '${voice}'; speech-bridge maps it to '${replacement}'`,
      });
    }
  }
  return out;
}

const TRANSCRIBE_CONTEXT = /transcri|whisper|audio\/transcriptions|gpt-transcribe/i;
/** Evidence that the code around a `language` field builds an OpenAI transcription request, not UI settings. */
const OPENAI_TRANSCRIBE_REQUEST = /audio[./]transcriptions|createTranscription|gpt-transcribe|whisper-1|gpt-4o(?:-mini)?-transcribe/i;
const FORMAT_VALUES = ["verbose_json", "diarized_json", "srt", "vtt"];
const LANGUAGE_KEY = /(?<![\w-])(?:(["'])language\1\s*[:,)]|language\s*[:=](?!=)|\.language\s*=(?!=))/g;

/** Request fields gpt-transcribe does not take, in files that build transcription requests. */
export function detectTranscribeParams(file: RepoFile): Finding[] {
  if (DOC_EXT.test(file.path) || !TRANSCRIBE_CONTEXT.test(file.text)) return [];
  const text = file.text;
  const starts = lineStarts(text);
  const out: Finding[] = [];
  for (const value of FORMAT_VALUES) {
    const re = new RegExp(`(["'\`])${value}\\1`, "g");
    for (const m of text.matchAll(re)) {
      const at = m.index + 1;
      const b = base(file, starts, at, value);
      if (isCommentLine(lineText(text, starts, b.line))) continue;
      out.push({
        ruleId: "OAI-TRANSCRIBE-RESPONSE-FORMAT",
        ...b,
        confidence: value === "verbose_json" ? "high" : "medium",
        engine: "own",
        note: "gpt-transcribe answers json only: segments/words from verbose_json are gone, so the consumer needs a change too",
      });
    }
  }
  for (const m of text.matchAll(/timestamp_granularities/g)) {
    const b = base(file, starts, m.index, "timestamp_granularities");
    if (isCommentLine(lineText(text, starts, b.line))) continue;
    out.push({ ruleId: "OAI-TRANSCRIBE-RESPONSE-FORMAT", ...b, confidence: "high", engine: "own", note: "needs verbose_json, which gpt-transcribe does not have" });
  }
  // `language` only counts in the transcription request itself, not in UI code that happens to share the file
  for (const m of text.matchAll(LANGUAGE_KEY)) {
    const at = m.index + m[0].indexOf("language");
    const region = text.slice(Math.max(0, at - 600), Math.min(text.length, at + 600));
    if (!OPENAI_TRANSCRIBE_REQUEST.test(region)) continue;
    if (/languages/.test(text.slice(at, at + 9))) continue;
    const b = base(file, starts, at, "language");
    const line = lineText(text, starts, b.line);
    if (isCommentLine(line)) continue;
    out.push({
      ruleId: "OAI-TRANSCRIBE-LANGUAGES",
      ...b,
      confidence: TEST_PATH.test(file.path) ? "low" : "medium",
      engine: "own",
      note: "gpt-transcribe wants languages[] (array); a lone `language` hint is not part of its contract",
    });
  }
  return out;
}

/** The /v1/audio/translations endpoint goes away on Feb 26 with no model to swap to. */
export function detectTranslations(file: RepoFile): Finding[] {
  const text = file.text;
  if (DOC_EXT.test(file.path) || !/audio[./]translations/.test(text)) return [];
  const starts = lineStarts(text);
  const out: Finding[] = [];
  for (const m of text.matchAll(/\/v1\/audio\/translations|audio\.translations\b|audio\/translations/g)) {
    const b = base(file, starts, m.index, m[0]);
    if (isCommentLine(lineText(text, starts, b.line))) continue;
    out.push({ ruleId: "OAI-2027-02-26-TRANSLATIONS", ...b, confidence: "high", engine: "own" });
  }
  return out;
}

export function detectOwn(file: RepoFile): Finding[] {
  const all = [...detectModelIds(file), ...detectClaudeSampling(file), ...detectLegacyVoices(file), ...detectTranscribeParams(file), ...detectTranslations(file)];
  if (!TEST_PATH.test(file.path)) return all;
  // tests pin old values on purpose (mocks, fixtures); they are where the proof goes, not what gets patched
  return all.map(({ edit: _edit, ...f }) => ({ ...f, confidence: "low" as const }));
}
