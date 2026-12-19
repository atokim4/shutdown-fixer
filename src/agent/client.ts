/**
 * Client for any OpenAI-compatible /chat/completions endpoint with tool calling: Nebius Token Factory,
 * OpenAI, vLLM, llama.cpp server, Ollama's /v1. Plain fetch, no SDK, so the wire format is visible here.
 */
import { providerName } from "../telemetry/sentry.ts";
import { recoverTextToolCalls } from "./text-calls.ts";
import type { AssistantMessage, ChatModel, ChatRequest, ChatResponse, ResponseMeta, ToolCall } from "./types.ts";

/** Nebius Token Factory's OpenAI-compatible base URL (docs.tokenfactory.nebius.com, read 2026-12-19). */
export const NEBIUS_BASE_URL = "https://api.tokenfactory.nebius.com/v1/";

export interface ClientOptions {
  baseURL: string;
  apiKey: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  /** Retries for 429 / 5xx / network errors, with exponential backoff. */
  maxRetries?: number;
  fetch?: typeof fetch;
  /**
   * Turn tool calls the model wrote as text (fenced JSON, <tool_call> tags) into real calls when the server sent
   * none. Default on; small open-weight models need it (see text-calls.ts).
   */
  recoverTextToolCalls?: boolean;
  /** Injected for tests so backoff does not actually wait. */
  sleep?: (ms: number) => Promise<void>;
}

export type ModelErrorKind = "http" | "network" | "timeout" | "bad_response";

export class ModelError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly kind: ModelErrorKind = status ? "http" : "bad_response",
  ) {
    super(message);
    this.name = "ModelError";
  }
}

/**
 * Output cap per model request. Tool calls are short; a patch of a few hunks fits easily. The old 4096 let a 3B
 * model re-narrate every finding in markdown for 4096 tokens (~4.5 min on CPU), past the request timeout.
 */
export const DEFAULT_MAX_TOKENS = 1024;

const isTimeout = (e: unknown) => (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";

interface WireChoice {
  message?: { role?: string; content?: string | null; tool_calls?: Partial<ToolCall>[] };
  finish_reason?: string;
}

/** Normalise the assistant message: some servers omit `type`, send `arguments` as an object, or skip ids. */
export function normaliseMessage(raw: WireChoice["message"], step: number): AssistantMessage {
  if (!raw) throw new ModelError("response has no choices[0].message");
  const calls = (raw.tool_calls ?? []).map((c, i): ToolCall => {
    const fn = c.function as { name?: string; arguments?: unknown } | undefined;
    if (!fn?.name) throw new ModelError(`tool call ${i} has no function name`);
    const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
    return { id: c.id || `call_${step}_${i}`, type: "function", function: { name: fn.name, arguments: args } };
  });
  return { role: "assistant", content: raw.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) };
}

interface WireResponse {
  id?: string;
  model?: string;
  choices?: WireChoice[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
  /** llama.cpp server extension. */
  timings?: { cache_n?: number; prompt_ms?: number; predicted_ms?: number; predicted_per_second?: number };
}

export function responseMeta(r: WireResponse, attempts: number): ResponseMeta {
  const meta: ResponseMeta = { attempts };
  if (r.model) meta.responseModel = r.model;
  if (r.id) meta.responseId = r.id;
  const cached = r.usage?.prompt_tokens_details?.cached_tokens ?? r.timings?.cache_n;
  if (typeof cached === "number") meta.cachedTokens = cached;
  if (typeof r.timings?.predicted_per_second === "number") meta.tokensPerSecond = Math.round(r.timings.predicted_per_second * 100) / 100;
  if (typeof r.timings?.prompt_ms === "number") meta.promptMs = Math.round(r.timings.prompt_ms);
  if (typeof r.timings?.predicted_ms === "number") meta.predictedMs = Math.round(r.timings.predicted_ms);
  return meta;
}

export class OpenAICompatibleModel implements ChatModel {
  readonly name: string;
  readonly provider: string;
  private calls = 0;
  constructor(private readonly opts: ClientOptions) {
    if (!opts.apiKey) throw new ModelError("no API key: set SHUTDOWN_FIXER_API_KEY (or NEBIUS_API_KEY)");
    if (!opts.model) throw new ModelError("no model: set SHUTDOWN_FIXER_MODEL");
    this.name = opts.model;
    this.provider = providerName(opts.baseURL);
  }

  async complete(req: ChatRequest): Promise<ChatResponse> {
    const url = this.opts.baseURL.replace(/\/+$/, "") + "/chat/completions";
    const body = JSON.stringify({
      model: this.opts.model,
      messages: req.messages,
      tools: req.tools,
      tool_choice: "auto",
      temperature: this.opts.temperature ?? 0,
      max_tokens: this.opts.maxTokens ?? DEFAULT_MAX_TOKENS,
    });
    const doFetch = this.opts.fetch ?? fetch;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const retries = this.opts.maxRetries ?? 3;
    let lastError: ModelError | undefined;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt) await sleep(500 * 2 ** (attempt - 1));
      let res: Response;
      let text: string;
      const timeoutMs = this.opts.timeoutMs ?? 120_000;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey}` },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        text = await res.text();
      } catch (e) {
        // A timed-out request is not retried: at temperature 0 the same request runs away the same way again.
        // (Seen in a trace: 4 attempts x 120 s on one chat span, 483 s for nothing.)
        if (isTimeout(e)) throw new ModelError(`timed out after ${Math.round(timeoutMs / 1000)} s`, undefined, "timeout");
        lastError = new ModelError(`network error: ${(e as Error).message}`, undefined, "network");
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        lastError = new ModelError(`HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);
        continue;
      }
      if (!res.ok) throw new ModelError(`HTTP ${res.status}: ${text.slice(0, 500)}`, res.status);
      let parsed: WireResponse;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ModelError(`response is not JSON: ${text.slice(0, 200)}`);
      }
      const choice = parsed.choices?.[0];
      const step = this.calls++;
      let message = normaliseMessage(choice?.message, step);
      let fromText = 0;
      if (!message.tool_calls && this.opts.recoverTextToolCalls !== false) {
        const got = recoverTextToolCalls(message.content, req.tools.map((t) => t.function.name), step);
        if (got) {
          message = { role: "assistant", content: got.rest, tool_calls: got.calls };
          fromText = got.calls.length;
        }
      }
      const out: ChatResponse = { message };
      if (choice?.finish_reason) out.finishReason = choice.finish_reason;
      if (parsed.usage) out.usage = { prompt_tokens: parsed.usage.prompt_tokens ?? 0, completion_tokens: parsed.usage.completion_tokens ?? 0 };
      out.meta = { ...responseMeta(parsed, attempt + 1), ...(fromText ? { toolCallsFromText: fromText } : {}) };
      return out;
    }
    throw lastError ?? new ModelError("no attempts made");
  }
}

/** Build a client from env: SHUTDOWN_FIXER_BASE_URL (default Nebius), SHUTDOWN_FIXER_API_KEY or NEBIUS_API_KEY, SHUTDOWN_FIXER_MODEL. */
export function modelFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAICompatibleModel {
  return new OpenAICompatibleModel({
    baseURL: env.SHUTDOWN_FIXER_BASE_URL || NEBIUS_BASE_URL,
    apiKey: env.SHUTDOWN_FIXER_API_KEY || env.NEBIUS_API_KEY || "",
    model: env.SHUTDOWN_FIXER_MODEL || "",
    recoverTextToolCalls: env.SHUTDOWN_FIXER_TEXT_TOOL_CALLS !== "0",
    ...(env.SHUTDOWN_FIXER_MAX_TOKENS ? { maxTokens: Number(env.SHUTDOWN_FIXER_MAX_TOKENS) } : {}),
    ...(env.SHUTDOWN_FIXER_TIMEOUT_S ? { timeoutMs: Number(env.SHUTDOWN_FIXER_TIMEOUT_S) * 1000 } : {}),
  });
}
