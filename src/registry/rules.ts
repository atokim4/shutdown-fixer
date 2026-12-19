import type { Failure, Rule, Source } from "./types.ts";

const OPENAI_DEPRECATIONS = "https://developers.openai.com/api/docs/deprecations";
const CLAUDE_DEPRECATIONS = "https://platform.claude.com/docs/en/about-claude/model-deprecations";
const READ = "2026-12-19";

const oaiRow = (quote: string): Source => ({ url: OPENAI_DEPRECATIONS, fetched: READ, quote, grade: "primary" });
const claudeRow = (quote: string): Source => ({ url: CLAUDE_DEPRECATIONS, fetched: READ, quote, grade: "primary" });

// OpenAI does not publish the post-shutdown body; it answers unknown models with 404 model_not_found today.
const OAI_404: Failure = { status: 404, code: "model_not_found", assumedBody: true };
// Anthropic documents this one: "the Messages API returns a 404 not_found_error".
const ANT_404: Failure = { status: 404, code: "not_found_error", assumedBody: false };

function oaiModel(
  id: string,
  shutdown: string,
  ids: string[],
  replacement: string,
  opts: { swapIsEnough?: boolean; noIdSwap?: boolean; caveat?: string; title?: string } = {},
): Rule {
  return {
    id,
    vendor: "openai",
    kind: "model-retired",
    title: opts.title ?? `OpenAI ${ids[0]} shuts down ${shutdown}`,
    shutdown,
    ids,
    replacement,
    swapIsEnough: opts.swapIsEnough ?? true,
    failure: OAI_404,
    source: oaiRow(`${shutdown}: ${ids.join(", ")} -> ${replacement}`),
    ...(opts.caveat ? { caveat: opts.caveat } : {}),
    ...(opts.noIdSwap ? { noIdSwap: true } : {}),
  };
}

export const RULES: readonly Rule[] = [
  // ---------------------------------------------------------------- OpenAI, already shut down in Dec 2026
  oaiModel("OAI-2026-12-11-GPT5", "2026-12-11", ["gpt-5", "gpt-5-2025-08-07", "o3", "o3-2025-04-16"], "gpt-6.2-sol"),
  oaiModel("OAI-2026-12-11-GPT5-MINI", "2026-12-11", ["gpt-5-mini", "gpt-5-mini-2025-08-07"], "gpt-6.1-terra"),
  oaiModel("OAI-2026-12-11-GPT5-NANO", "2026-12-11", ["gpt-5-nano", "gpt-5-nano-2025-08-07"], "gpt-6-luna"),
  oaiModel(
    "OAI-2026-12-11-PRO",
    "2026-12-11",
    ["gpt-5-pro", "gpt-5-pro-2025-10-06", "o3-pro", "o3-pro-2025-06-10"],
    "gpt-6.2-sol",
    { swapIsEnough: false, noIdSwap: true, caveat: "Pro mode needs the Responses API with reasoning.mode: pro, not just a new id." },
  ),
  // ---------------------------------------------------------------- OpenAI, Jan-Feb 2027
  oaiModel(
    "OAI-2027-01-06-TTS",
    "2027-01-06",
    ["tts-1", "tts-1-hd", "gpt-4o-mini-tts", "gpt-4o-mini-tts-2025-03-20", "gpt-4o-mini-tts-2025-12-15"],
    "gpt-realtime-2.1-mini",
    {
      swapIsEnough: false,
      noIdSwap: true,
      title: "OpenAI /v1/audio/speech models shut down 2027-01-06",
      caveat:
        "The replacement is a Realtime model, so the call moves from POST /v1/audio/speech to a Realtime session. " +
        "fable, nova and onyx do not exist on Realtime.",
    },
  ),
  oaiModel(
    "OAI-2027-01-14-GPT4O",
    "2027-01-14",
    [
      "gpt-4o",
      "gpt-4o-2024-08-06",
      "gpt-4o-2024-11-20",
      "gpt-4o-mini",
      "gpt-4o-mini-2024-07-18",
      "gpt-4.1",
      "gpt-4.1-2025-04-14",
      "gpt-4.1-mini",
      "gpt-4.1-mini-2025-04-14",
    ],
    "gpt-6-luna",
    { caveat: "gpt-6-luna is a reasoning model: check temperature and max_tokens on the same call." },
  ),
  oaiModel(
    "OAI-2027-01-20-REALTIME",
    "2027-01-20",
    ["gpt-realtime", "gpt-realtime-2025-08-28", "gpt-4o-realtime"],
    "gpt-realtime-2.1",
  ),
  oaiModel(
    "OAI-2027-01-20-REALTIME-MINI",
    "2027-01-20",
    ["gpt-realtime-mini", "gpt-realtime-mini-2025-12-15", "gpt-4o-mini-realtime"],
    "gpt-realtime-2.1-mini",
  ),
  oaiModel(
    "OAI-2027-01-20-AUDIO",
    "2027-01-20",
    ["gpt-audio", "gpt-audio-2025-08-28", "gpt-4o-audio", "gpt-audio-mini", "gpt-audio-mini-2025-12-15", "gpt-4o-mini-audio"],
    "gpt-audio-1.5",
  ),
  oaiModel(
    "OAI-2027-01-20-MINI-TRANSCRIBE-0320",
    "2027-01-20",
    ["gpt-4o-mini-transcribe-2025-03-20"],
    "gpt-transcribe",
    {
      caveat:
        "OpenAI names gpt-4o-mini-transcribe-2025-12-15 as the replacement, but that one shuts down on 2027-02-26, " +
        "so we go straight to gpt-transcribe.",
    },
  ),
  oaiModel("OAI-2027-02-10-IMAGE2", "2027-02-10", ["gpt-image-2", "gpt-image-2-2026-04-21"], "gpt-image-2.6-sunburst"),
  oaiModel(
    "OAI-2027-02-26-TRANSCRIBE",
    "2027-02-26",
    ["whisper-1", "gpt-4o-transcribe", "gpt-4o-mini-transcribe", "gpt-4o-mini-transcribe-2025-12-15", "gpt-4o-transcribe-diarize"],
    "gpt-transcribe",
    {
      swapIsEnough: false,
      caveat:
        "gpt-transcribe returns json only (no verbose_json, srt, vtt, diarized_json) and takes `languages` (array) instead of `language`.",
    },
  ),
  {
    id: "OAI-2027-02-26-TRANSLATIONS",
    vendor: "openai",
    kind: "endpoint-retired",
    title: "OpenAI /v1/audio/translations shuts down 2027-02-26",
    shutdown: "2027-02-26",
    ids: ["/v1/audio/translations", "audio.translations"],
    replacement: "/v1/realtime/translations",
    swapIsEnough: false,
    failure: { status: 404, code: "not_found", assumedBody: true },
    source: oaiRow("Feb 26, 2027: /v1/audio/translations (endpoint) -> /v1/realtime/translations"),
  },
  // ---------------------------------------------------------------- OpenAI request-shape rules for the replacements
  {
    id: "OAI-TRANSCRIBE-RESPONSE-FORMAT",
    vendor: "openai",
    kind: "param-rejected",
    title: "gpt-transcribe has no verbose_json / srt / vtt / diarized_json",
    shutdown: "2027-02-26",
    ids: ["verbose_json", "srt", "vtt", "diarized_json", "timestamp_granularities"],
    replacement: "json",
    swapIsEnough: false,
    failure: { status: 400, code: "invalid_value", assumedBody: true },
    source: {
      url: "https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create",
      fetched: READ,
      quote: "Use json with gpt-transcribe. This model does not support verbose_json or diarized_json.",
      grade: "primary",
    },
  },
  {
    id: "OAI-TRANSCRIBE-LANGUAGES",
    vendor: "openai",
    kind: "param-rejected",
    title: "gpt-transcribe takes `languages` (array), not `language`",
    shutdown: "2027-02-26",
    ids: ["language"],
    replacement: "languages",
    swapIsEnough: false,
    // The reference says "do not send both" but documents no error for `language` alone: the stub ignores it
    // and the probe checks that the hint actually arrives as languages[].
    failure: { status: 200, code: "language_ignored", assumedBody: true },
    source: {
      url: "https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create",
      fetched: READ,
      quote: "language: For gpt-transcribe, use languages instead. Do not send both fields. languages: array, minItems 1",
      grade: "primary",
    },
  },
  {
    id: "OAI-REALTIME-LEGACY-VOICE",
    vendor: "openai",
    kind: "voice-unsupported",
    title: "fable, nova and onyx are not Realtime voices",
    shutdown: "2027-01-06",
    ids: ["fable", "nova", "onyx"],
    replacement: "alloy",
    swapIsEnough: true,
    failure: { status: 400, code: "invalid_value", assumedBody: true },
    source: {
      url: "https://developers.openai.com/api/docs/guides/text-to-speech",
      fetched: READ,
      quote: "users of fable, nova or onyx must pick a different voice before they migrate to Realtime",
      grade: "primary",
    },
  },
  // ---------------------------------------------------------------- Anthropic
  {
    id: "ANT-2027-01-22-OPUS45",
    vendor: "anthropic",
    kind: "model-retired",
    title: "Claude Opus 4.5 retires 2027-01-22",
    shutdown: "2027-01-22",
    ids: ["claude-opus-4-5", "claude-opus-4-5-20251101"],
    replacement: "claude-opus-5-5",
    swapIsEnough: false,
    failure: ANT_404,
    source: claudeRow("January 22, 2027 | claude-opus-4-5-20251101 | claude-opus-5-5 (includes claude-opus-4-5)"),
    caveat: "claude-opus-5-5 rejects temperature/top_p/top_k: the same call must drop them (see ANT-SAMPLING-400).",
  },
  {
    id: "ANT-2026-11-30-SONNET45",
    vendor: "anthropic",
    kind: "model-retired",
    title: "Claude Sonnet 4.5 retired 2026-11-30",
    shutdown: "2026-11-30",
    ids: ["claude-sonnet-4-5", "claude-sonnet-4-5-20250929"],
    replacement: "claude-sonnet-5-5",
    swapIsEnough: false,
    failure: ANT_404,
    source: claudeRow("November 30, 2026 | claude-sonnet-4-5-20250929 | claude-sonnet-5-5 (Bedrock bedrock-runtime still serves it)"),
    caveat: "claude-sonnet-5-5 rejects temperature/top_p/top_k: the same call must drop them (see ANT-SAMPLING-400).",
  },
  {
    id: "ANT-RETIRED-EARLIER",
    vendor: "anthropic",
    kind: "model-retired",
    title: "Claude model already retired",
    shutdown: "2026-08-05",
    dateNote: "retired between 2025-07 and 2026-08",
    ids: [
      "claude-opus-4-1-20250805",
      "claude-opus-4-1",
      "claude-opus-4-20250514",
      "claude-opus-4-0",
      "claude-sonnet-4-20250514",
      "claude-sonnet-4-0",
      "claude-3-7-sonnet-20250219",
      "claude-3-7-sonnet-latest",
      "claude-3-5-haiku-20241022",
      "claude-3-5-haiku-latest",
      "claude-3-haiku-20240307",
      "claude-3-5-sonnet-20240620",
      "claude-3-5-sonnet-20241022",
      "claude-3-5-sonnet-latest",
      "claude-3-opus-20240229",
      "claude-3-opus-latest",
      "claude-3-sonnet-20240229",
      "claude-2.0",
      "claude-2.1",
    ],
    replacement: "claude-sonnet-5-5",
    swapIsEnough: false,
    failure: ANT_404,
    source: claudeRow("Model status table: these ids are Retired; replacements claude-sonnet-5-5 / claude-opus-4-8 / claude-haiku-4-5"),
  },
  {
    id: "ANT-SAMPLING-400",
    vendor: "anthropic",
    kind: "param-rejected",
    title: "temperature / top_p / top_k return 400 on Claude 4.7+ and API version 2026-10-21",
    shutdown: "2027-01-22",
    dateNote: "already live for Claude 4.7+; hits every Opus 4.5 caller on its forced upgrade",
    ids: ["temperature", "top_p", "top_k", "topP", "topK"],
    replacement: null,
    swapIsEnough: true,
    failure: { status: 400, code: "invalid_request_error", assumedBody: false },
    source: claudeRow(
      "temperature, top_p, top_k: Removed in API version 2026-10-21, returns a 400 error. Earlier API versions return it " +
        "when set to a non-default value on Claude 4.7 and later models",
    ),
  },
  // ---------------------------------------------------------------- Salesforce
  {
    id: "SF-2027-02-20-PASSWORD-OAUTH",
    vendor: "salesforce",
    kind: "auth-flow-retired",
    title: "Salesforce OAuth username-password flow stops 2027-02-20",
    shutdown: "2027-02-20",
    ids: ["grant_type=password"],
    replacement: "client_credentials",
    swapIsEnough: false,
    failure: { status: 400, code: "invalid_grant", assumedBody: false },
    source: {
      url: "https://help.salesforce.com/s/articleView?id=005461279&type=1",
      fetched: READ,
      quote:
        "On February 20, 2027, Salesforce stops supporting the OAuth 2.0 username-password flow ... the token request fails " +
        'with {"error":"invalid_grant","error_description":"authentication failure"}',
      grade: "primary",
    },
  },
  {
    id: "SF-SUMMER27-SOAP-LOGIN",
    vendor: "salesforce",
    kind: "auth-flow-retired",
    title: "Salesforce SOAP login() retires in Summer '27",
    shutdown: null,
    dateNote: "Summer '27 (API 31.0-64.0)",
    ids: ["login()"],
    replacement: "client_credentials",
    swapIsEnough: false,
    failure: { status: 500, code: "INVALID_OPERATION", assumedBody: true },
    source: {
      url: "https://github.com/jsforce/jsforce/blob/main/src/connection.ts",
      fetched: READ,
      quote: "jsforce loginBySoap: The SOAP login() API will be retired in Summer '27 (API version 65.0)",
      grade: "vendor-notice",
    },
  },
  // ---------------------------------------------------------------- Shopify
  {
    id: "SHOP-2027-01-01-EXPIRING-OFFLINE",
    vendor: "shopify",
    kind: "token-expiry",
    title: "Shopify public apps must use expiring offline tokens",
    shutdown: "2027-01-01",
    dateNote: "delisted and no new installs Jan 1 2027; Admin API 403 for non-expiring tokens from Apr 1 2027",
    ids: ["offline access token"],
    replacement: "expiring offline token + refresh",
    swapIsEnough: false,
    failure: { status: 401, code: "invalid_token", assumedBody: true },
    source: {
      url: "https://shopify.dev/changelog/expiring-offline-access-tokens-required-for-all-public-apps-as-of-january-1-2027",
      fetched: READ,
      quote: "Public apps that still use non-expiring offline access tokens are delisted and blocked from new installs on January 1, 2027",
      grade: "primary",
    },
    caveat: "Expiring offline tokens live one hour; code that reads a token from the DB and calls the Admin API must refresh it.",
  },
];

const byId = new Map(RULES.map((r) => [r.id, r]));

export function getRule(id: string): Rule {
  const rule = byId.get(id);
  if (!rule) throw new Error(`unknown rule ${id}`);
  return rule;
}

const modelIndex = new Map<string, Rule>();
for (const rule of RULES) {
  if (rule.kind !== "model-retired") continue;
  for (const id of rule.ids) {
    if (modelIndex.has(id)) throw new Error(`model id ${id} is in two rules`);
    modelIndex.set(id, rule);
  }
}

/**
 * Rule for a model id as code spells it: router prefixes (`openai/`, `openrouter/openai/`, `anthropic/`, `claude/`),
 * Bedrock ids (`us.anthropic.<id>-v1:0`) and Vertex ids (`<id>@20251101`) are reduced to the vendor id first.
 */
export function ruleForModel(raw: string): Rule | undefined {
  const id = raw
    .trim()
    .toLowerCase()
    // fine-tuned: ft:<base>:<org>::<id> shuts down with its base model
    .replace(/^ft:([^:]+):.*$/, "$1")
    .replace(/^(?:openrouter\/)?(?:openai|anthropic)[/:]/, "")
    .replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, "")
    .replace(/^claude\//, "")
    .replace(/-v\d+(?::\d+)?$/, "");
  const direct = modelIndex.get(id);
  if (direct) return direct;
  const at = id.indexOf("@");
  if (at === -1) return undefined;
  // Vertex: claude-opus-4-5@20251101 is the dated snapshot claude-opus-4-5-20251101
  return modelIndex.get(`${id.slice(0, at)}-${id.slice(at + 1)}`) ?? modelIndex.get(id.slice(0, at));
}

/** Days from `today` to the rule's shutdown (negative = already shut down). null when there is no exact day. */
export function daysLeft(rule: Rule, today: string): number | null {
  if (!rule.shutdown) return null;
  return Math.round((Date.parse(`${rule.shutdown}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}
