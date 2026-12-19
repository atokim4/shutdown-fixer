/**
 * Client for any OpenAI-compatible /chat/completions endpoint with tool calling: Nebius Token Factory,
 * OpenAI, vLLM, llama.cpp server, Ollama's /v1. Plain fetch, no SDK, so the wire format is visible here.
 */
import type { AssistantMessage, ChatModel, ChatRequest, ChatResponse, ToolCall } from "./types.ts";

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
  /** Injected for tests so backoff does not actually wait. */
  sleep?: (ms: number) => Promise<void>;
}

export class ModelError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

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

export class OpenAICompatibleModel implements ChatModel {
  readonly name: string;
  private calls = 0;
  constructor(private readonly opts: ClientOptions) {
    if (!opts.apiKey) throw new ModelError("no API key: set SHUTDOWN_FIXER_API_KEY (or NEBIUS_API_KEY)");
    if (!opts.model) throw new ModelError("no model: set SHUTDOWN_FIXER_MODEL");
    this.name = opts.model;
  }

  async complete(req: ChatRequest): Promise<ChatResponse> {
    const url = this.opts.baseURL.replace(/\/+$/, "") + "/chat/completions";
    const body = JSON.stringify({
      model: this.opts.model,
      messages: req.messages,
      tools: req.tools,
      tool_choice: "auto",
      temperature: this.opts.temperature ?? 0,
      max_tokens: this.opts.maxTokens ?? 4096,
    });
    const doFetch = this.opts.fetch ?? fetch;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const retries = this.opts.maxRetries ?? 3;
    let lastError: ModelError | undefined;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt) await sleep(500 * 2 ** (attempt - 1));
      let res: Response;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey}` },
          body,
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 120_000),
        });
      } catch (e) {
        lastError = new ModelError(`network error: ${(e as Error).message}`);
        continue;
      }
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) {
        lastError = new ModelError(`HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);
        continue;
      }
      if (!res.ok) throw new ModelError(`HTTP ${res.status}: ${text.slice(0, 500)}`, res.status);
      let parsed: { choices?: WireChoice[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ModelError(`response is not JSON: ${text.slice(0, 200)}`);
      }
      const choice = parsed.choices?.[0];
      const message = normaliseMessage(choice?.message, this.calls++);
      const out: ChatResponse = { message };
      if (choice?.finish_reason) out.finishReason = choice.finish_reason;
      if (parsed.usage) out.usage = { prompt_tokens: parsed.usage.prompt_tokens ?? 0, completion_tokens: parsed.usage.completion_tokens ?? 0 };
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
  });
}
