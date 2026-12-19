/**
 * Contract probe: rebuild the request a finding's call site sends, send it over real HTTP to the post-shutdown
 * stub, and record what came back. Run once on the original text and once on the patched text; a fix is
 * proven when the first fails and the second passes.
 *
 * Each probe isolates its own rule. A sampling-parameter probe talks to the model the code is moving to (it is
 * about the parameter, not the id), and a model-id probe sends only the id (it is about the id, not the params).
 */
import type { Finding } from "../detect/types.ts";
import { getRule, ruleForModel } from "../registry/rules.ts";
import type { Rule } from "../registry/types.ts";
import { literalAt, mapLine, readCallSite, type CallSite } from "./callsite.ts";
import { buildSfProbe, soapEnvelope } from "./sf.ts";

export interface ProbeRequest {
  path: string;
  headers: Record<string, string>;
  /** JSON body, or multipart fields when `multipart` is true (arrays become repeated `key[]` fields, like the SDKs). */
  body: Record<string, unknown>;
  multipart: boolean;
  /** Non-JSON bodies: an OAuth form post, or a SOAP envelope built from `body`. */
  encoding?: "form" | "soap";
  /** Which stub host gets the request (default: the LLM stub). */
  target?: "llm" | "sf-login" | "sf-my-domain";
}

export interface ProbeOutcome {
  request: ProbeRequest;
  status: number;
  /** Vendor error code / type from the body, when there is one. */
  code: string | null;
  message: string | null;
  /** True when the stub saw this finding's rule in the request (it labels each request it judges). */
  ruleHit: boolean;
  failed: boolean;
}

export type ProbeSkip = { skipped: string };

/**
 * fail-pass: fails on the original, passes on the patch (proven fix).
 * still-failing: a patch was applied but the call still fails.
 * unpatched: fails on the original and no patch touched it (needs a human or the agent).
 * passes-without-fix: the stub accepts the original call, so the finding is not proven to break.
 * not-probeable: the request could not be rebuilt from source (variables, unsupported vendor).
 * text-only: the id sits inside prose (a label, placeholder, error message), not in a request; nothing to probe.
 */
export type Verdict = "fail-pass" | "still-failing" | "unpatched" | "passes-without-fix" | "not-probeable" | "text-only";

/** True when the literal holding the id is prose ("e.g., gpt-4o", "OpenAI ASR (whisper-1)") rather than an id. */
export function isProse(literal: string): boolean {
  return /\s/.test(literal.trim());
}

export interface Proof {
  ruleId: string;
  file: string;
  line: number;
  verdict: Verdict;
  before: ProbeOutcome | ProbeSkip;
  after: ProbeOutcome | ProbeSkip | null;
  note?: string;
}

const ANTHROPIC_VERSION = "2023-06-01";

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** The model the call is heading to: the site's own literal, its replacement when that is retired, or `fallback`. */
function targetModel(site: CallSite, fileText: string, vendor: "openai" | "anthropic", fallback: string): string {
  let m = str(site.values.model);
  if (!m && vendor === "anthropic") m = /["'`]((?:anthropic[./])?claude-[\w.-]+)["'`]/.exec(fileText)?.[1];
  if (!m) return fallback;
  const r = ruleForModel(m);
  return r?.replacement ?? m;
}

const SPEECH_RULES = new Set(["OAI-2027-01-06-TTS"]);
const TRANSCRIBE_RULES = new Set(["OAI-2027-02-26-TRANSCRIBE", "OAI-2027-01-20-MINI-TRANSCRIBE-0320"]);
const IMAGE_RULES = new Set(["OAI-2027-02-10-IMAGE2"]);

/** Build the probe request for a rule from the text around the finding. */
export function buildProbe(rule: Rule, text: string, line: number, column: number): ProbeRequest | ProbeSkip {
  const site = readCallSite(text, line);
  if (rule.kind === "model-retired") {
    const model = literalAt(text, line, column);
    if (!model) return { skipped: "no literal model id on the line" };
    if (rule.vendor === "anthropic") {
      return {
        path: "/v1/messages",
        headers: { "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json" },
        body: { model, max_tokens: 16, messages: [{ role: "user", content: "probe" }] },
        multipart: false,
      };
    }
    if (SPEECH_RULES.has(rule.id)) return json("/v1/audio/speech", { model, voice: "alloy", input: "probe" });
    if (TRANSCRIBE_RULES.has(rule.id)) return { path: "/v1/audio/transcriptions", headers: {}, body: { model, file: "probe.wav" }, multipart: true };
    if (IMAGE_RULES.has(rule.id)) return json("/v1/images/generations", { model, prompt: "probe" });
    return json("/v1/chat/completions", { model, messages: [{ role: "user", content: "probe" }] });
  }
  switch (rule.id) {
    case "ANT-SAMPLING-400": {
      const body: Record<string, unknown> = { model: targetModel(site, text, "anthropic", "claude-opus-5-5"), max_tokens: 16, messages: [{ role: "user", content: "probe" }] };
      for (const p of ["temperature", "top_p", "top_k"]) {
        const v = site.values[p];
        // the value itself does not matter for the rule, only that the key is sent; keep literals, stand in for variables.
        // `temperature=None` is not a removal: the SDK sends null, so the key is still on the wire.
        if (v !== undefined) body[p] = v;
        else if (site.unresolved.includes(p)) body[p] = 0.5;
        else if (site.nulls.includes(p)) body[p] = null;
      }
      return { path: "/v1/messages", headers: { "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json" }, body, multipart: false };
    }
    case "OAI-TRANSCRIBE-RESPONSE-FORMAT":
    case "OAI-TRANSCRIBE-LANGUAGES": {
      const body: Record<string, unknown> = { model: targetModel(site, text, "openai", "gpt-transcribe"), file: "probe.wav" };
      const keys = rule.id === "OAI-TRANSCRIBE-LANGUAGES" ? ["language", "languages"] : ["response_format", "timestamp_granularities"];
      for (const k of keys) {
        const v = site.values[k];
        if (v !== undefined) body[k] = v;
        else if (site.unresolved.includes(k)) body[k] = k === "timestamp_granularities" || k === "languages" ? ["en"] : k === "response_format" ? "json" : "en";
      }
      return { path: "/v1/audio/transcriptions", headers: {}, body, multipart: true };
    }
    case "OAI-REALTIME-LEGACY-VOICE": {
      const voice = str(site.values.voice) ?? literalAt(text, line, column);
      if (!voice) return { skipped: "voice is not a literal at this call" };
      // after Jan 6 speech goes through a Realtime session, which is where the voice is checked
      return json("/v1/realtime/client_secrets", { session: { type: "realtime", model: "gpt-realtime-2.1-mini", audio: { output: { voice } } } });
    }
    case "OAI-2027-02-26-TRANSLATIONS": {
      const lineText = text.split("\n")[line - 1] ?? "";
      if (!/translations/.test(lineText)) return json("/v1/chat/completions", { model: "gpt-6-luna", messages: [] });
      return { path: "/v1/audio/translations", headers: {}, body: { model: "whisper-1", file: "probe.wav" }, multipart: true };
    }
    default:
      return { skipped: `no contract probe for ${rule.vendor} ${rule.kind} rules yet (prove it with a repo test)` };
  }
}

function json(path: string, body: Record<string, unknown>): ProbeRequest {
  return { path, headers: { "content-type": "application/json" }, body, multipart: false };
}

/** Send one probe to a running stub. */
export async function sendProbe(target: ProbeTarget, req: ProbeRequest, ruleId: string): Promise<ProbeOutcome> {
  const recorded = target.requests;
  let baseUrl = target.baseUrl;
  if (req.target === "sf-login" || req.target === "sf-my-domain") {
    if (!target.salesforce) throw new Error("probe needs the Salesforce stub, and none was given");
    baseUrl = req.target === "sf-login" ? target.salesforce.loginUrl : target.salesforce.myDomainUrl;
  }
  let init: RequestInit;
  if (req.encoding === "form") {
    const form = new URLSearchParams(Object.entries(req.body).map(([k, v]) => [k, String(v)]));
    init = { method: "POST", headers: req.headers, body: form };
  } else if (req.encoding === "soap") {
    init = { method: "POST", headers: req.headers, body: soapEnvelope(req.body) };
  } else if (req.multipart) {
    const form = new FormData();
    for (const [k, v] of Object.entries(req.body)) {
      if (k === "file") form.append("file", new Blob([new Uint8Array(44)], { type: "audio/wav" }), String(v));
      else if (Array.isArray(v)) v.forEach((x) => form.append(`${k}[]`, String(x)));
      else form.append(k, String(v));
    }
    init = { method: "POST", headers: req.headers, body: form };
  } else {
    init = { method: "POST", headers: req.headers, body: JSON.stringify(req.body) };
  }
  const before = recorded().length;
  const res = await fetch(baseUrl + req.path, init);
  const raw = await res.text();
  let code: string | null = null;
  let message: string | null = null;
  try {
    const body = JSON.parse(raw) as { error?: string | { code?: string; type?: string; message?: string }; error_description?: string };
    if (typeof body.error === "string") {
      // OAuth error shape: {"error":"invalid_grant","error_description":"authentication failure"}
      code = body.error;
      message = body.error_description ?? null;
    } else {
      code = body.error?.code ?? body.error?.type ?? null;
      message = body.error?.message ?? null;
    }
  } catch {
    // SOAP faults, audio bytes and other non-JSON bodies
    const fault = /<faultcode>(?:[\w]+:)?([^<]*)<\/faultcode>\s*<faultstring>([^<]*)<\/faultstring>/.exec(raw);
    if (fault) {
      code = fault[1] ?? null;
      message = fault[2] ?? null;
    }
  }
  const ruleHit = recorded().slice(before).some((r) => r.ruleId === ruleId);
  return { request: req, status: res.status, code, message, ruleHit, failed: res.status >= 400 || ruleHit };
}

export interface ProbeTarget {
  baseUrl: string;
  /** The stub's request log, so a probe can see which rule the stub matched. */
  requests: () => { ruleId: string | null }[];
  /** The Salesforce stub (seeded with SF_STUB), for Salesforce findings. */
  salesforce?: { loginUrl: string; myDomainUrl: string };
}

const sameRequest = (a: ProbeRequest, b: ProbeRequest) =>
  a.path === b.path && (a.target ?? "llm") === (b.target ?? "llm") && JSON.stringify(a.body) === JSON.stringify(b.body);

/** Salesforce rebuilds from the file (it needs the parser for the language); everything else from the text. */
function probeFor(rule: Rule, file: string, text: string, line: number, column: number): Promise<ProbeRequest | ProbeSkip> | ProbeRequest | ProbeSkip {
  if (rule.vendor === "salesforce") return buildSfProbe(file, text, line);
  return buildProbe(rule, text, line, column);
}

const isSkip = (x: object | null): x is ProbeSkip => !!x && "skipped" in x;

/**
 * Probe one finding on the original text and (when given) the patched text of its file.
 * `after` null means the fix was not applied, so only the "before" half is reported.
 */
export async function proveFinding(target: ProbeTarget, finding: Finding, before: string, after: string | null): Promise<Proof> {
  const rule = getRule(finding.ruleId);
  const head = { ruleId: finding.ruleId, file: finding.file, line: finding.line };
  if (rule.kind === "model-retired") {
    const lit = literalAt(before, finding.line, finding.column);
    if (lit !== undefined && isProse(lit)) {
      return { ...head, verdict: "text-only", before: { skipped: `the id is inside text, not a request: "${lit.slice(0, 80)}"` }, after: null };
    }
  }
  const reqBefore = await probeFor(rule, finding.file, before, finding.line, finding.column);
  if (isSkip(reqBefore)) return { ...head, verdict: "not-probeable", before: reqBefore, after: null };
  if (reqBefore.target?.startsWith("sf-") && !target.salesforce) {
    return { ...head, verdict: "not-probeable", before: { skipped: "the Salesforce stub was not started" }, after: null };
  }
  const outBefore = await sendProbe(target, reqBefore, rule.id);
  if (after === null) return { ...head, verdict: outBefore.failed ? "unpatched" : "passes-without-fix", before: outBefore, after: null };
  const moved = mapLine(before, after, finding.line);
  let reqAfter: ProbeRequest | ProbeSkip;
  if (moved.removed && rule.kind === "model-retired") reqAfter = { skipped: "the line with the model id was removed" };
  else {
    // column survives in-place swaps; for removed lines the call region is read from the line above
    reqAfter = await probeFor(rule, finding.file, after, moved.line, moved.removed ? 1 : finding.column);
  }
  const outAfter = isSkip(reqAfter) ? reqAfter : await sendProbe(target, reqAfter, rule.id);
  let verdict: Verdict;
  if (!outBefore.failed) verdict = "passes-without-fix";
  else if (isSkip(outAfter)) verdict = "not-probeable";
  else if (sameRequest(outBefore.request, outAfter.request)) verdict = outAfter.failed ? "unpatched" : "fail-pass";
  else verdict = outAfter.failed ? "still-failing" : "fail-pass";
  return { ...head, verdict, before: outBefore, after: outAfter };
}
