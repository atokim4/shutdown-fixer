/**
 * Sentry Agent Tracing for the fixer, by hand: the model client is plain fetch against any OpenAI-compatible
 * server (llama.cpp here), so no SDK integration can see it. Spans follow Sentry's gen_ai conventions:
 *
 *   shutdown_fixer.fix (transaction)
 *     shutdown_fixer.scan
 *     gen_ai.invoke_agent  "invoke_agent shutdown-fixer"
 *       gen_ai.chat          "chat <model>"        one per model request, with token usage
 *       gen_ai.execute_tool  "execute_tool <name>" one per tool call, error status on a broken call
 *     shutdown_fixer.reprove
 *     shutdown_fixer.repo_tests
 *
 * Nothing is sent unless SENTRY_DSN is set. The DSN only ever comes from the environment.
 * SHUTDOWN_FIXER_TRACE_CONTENT=0 keeps prompts, tool arguments and tool results out of the spans.
 */
import { conversationIdIntegration } from "@sentry/core";
import * as Sentry from "@sentry/node";
import type { ChatResponse, Message, ToolSpec } from "../agent/types.ts";

export const AGENT_NAME = "shutdown-fixer";
/** Span attributes are clipped so one huge tool result can't blow the envelope size limit. */
const MAX_ATTR = 20_000;

let enabled = false;
let recordContent = true;

export interface TelemetryOptions {
  dsn?: string | undefined;
  release?: string;
  environment?: string;
  recordContent?: boolean;
  /** Tests only: a custom transport (the local envelope sink). */
  transport?: Parameters<typeof Sentry.init>[0] extends infer O ? (O extends { transport?: infer T } ? T : never) : never;
}

/** Start Sentry when a DSN is configured. Returns whether tracing is on. */
export function initTelemetry(opts: TelemetryOptions = {}, env: NodeJS.ProcessEnv = process.env): boolean {
  const dsn = opts.dsn ?? env.SENTRY_DSN;
  if (!dsn) return false;
  recordContent = opts.recordContent ?? env.SHUTDOWN_FIXER_TRACE_CONTENT !== "0";
  Sentry.init({
    dsn,
    tracesSampleRate: 1,
    dataCollection: { userInfo: false, genAI: { inputs: recordContent, outputs: recordContent } },
    release: opts.release ?? env.SENTRY_RELEASE,
    environment: opts.environment ?? env.SENTRY_ENVIRONMENT ?? "local",
    // nothing here is an HTTP server and the model client is our own fetch: keep the default auto spans out
    defaultIntegrations: false,
    integrations: [conversationIdIntegration()],
    ...(opts.transport ? { transport: opts.transport } : {}),
  });
  enabled = true;
  return true;
}

export const telemetryEnabled = (): boolean => enabled;

export async function flushTelemetry(timeoutMs = 10_000): Promise<void> {
  if (enabled) await Sentry.flush(timeoutMs);
}

export async function closeTelemetry(timeoutMs = 10_000): Promise<void> {
  if (enabled) await Sentry.close(timeoutMs);
  enabled = false;
}

function clip(s: string, max = MAX_ATTR): string {
  return s.length <= max ? s : `${s.slice(0, max)}...[${s.length - max} chars cut]`;
}

function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

type Part =
  | { type: "text"; content: string }
  | { type: "tool_call"; id: string; name: string; arguments: unknown }
  | { type: "tool_call_response"; id: string; name?: string; content: string };

/** Chat-completions messages in Sentry's {role, parts} shape. The system prompt goes to gen_ai.system_instructions. */
export function toSentryMessages(messages: readonly Message[]): { role: string; parts: Part[] }[] {
  const names = new Map<string, string>();
  const out: { role: string; parts: Part[] }[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      const name = names.get(m.tool_call_id);
      out.push({ role: "tool", parts: [{ type: "tool_call_response", id: m.tool_call_id, ...(name ? { name } : {}), content: m.content }] });
      continue;
    }
    if (m.role === "user") {
      out.push({ role: "user", parts: [{ type: "text", content: m.content }] });
      continue;
    }
    const parts: Part[] = [];
    if (m.content) parts.push({ type: "text", content: m.content });
    for (const c of m.tool_calls ?? []) {
      names.set(c.id, c.function.name);
      parts.push({ type: "tool_call", id: c.id, name: c.function.name, arguments: parseArgs(c.function.arguments) });
    }
    out.push({ role: "assistant", parts });
  }
  return out;
}

/** Guess the provider from the base URL, for gen_ai.provider.name. */
export function providerName(baseURL: string | undefined): string {
  if (!baseURL) return "unknown";
  if (/tokenfactory\.nebius/.test(baseURL)) return "nebius";
  if (/api\.openai\.com/.test(baseURL)) return "openai";
  if (/127\.0\.0\.1|localhost/.test(baseURL)) return "llama.cpp";
  return "openai_compatible";
}

export interface ChatSpanInfo {
  model: string;
  provider: string;
  step: number;
  messages: readonly Message[];
  tools: readonly ToolSpec[];
}

/** One model request as a gen_ai.chat span. */
export async function traceChat(info: ChatSpanInfo, run: () => Promise<ChatResponse>): Promise<ChatResponse> {
  return Sentry.startSpan(
    {
      op: "gen_ai.chat",
      name: `chat ${info.model}`,
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": info.provider,
        "gen_ai.request.model": info.model,
        "gen_ai.agent.name": AGENT_NAME,
        "shutdown_fixer.step": info.step,
        "shutdown_fixer.request.messages": info.messages.length,
        "shutdown_fixer.request.chars": JSON.stringify(info.messages).length,
        ...(recordContent
          ? {
              "gen_ai.system_instructions": clip(info.messages.find((m) => m.role === "system")?.content ?? ""),
              "gen_ai.input.messages": clip(JSON.stringify(toSentryMessages(info.messages))),
              "gen_ai.tool.definitions": JSON.stringify(info.tools.map((t) => ({ name: t.function.name, description: t.function.description }))),
            }
          : {}),
      },
    },
    async (span) => {
      try {
        const res = await run();
        const m = res.meta;
        span.setAttribute("gen_ai.response.model", m?.responseModel ?? info.model);
        if (m?.responseId) span.setAttribute("gen_ai.response.id", m.responseId);
        if (res.finishReason) span.setAttribute("gen_ai.response.finish_reasons", JSON.stringify([res.finishReason]));
        if (res.usage) {
          span.setAttribute("gen_ai.usage.input_tokens", res.usage.prompt_tokens);
          span.setAttribute("gen_ai.usage.output_tokens", res.usage.completion_tokens);
          span.setAttribute("gen_ai.usage.total_tokens", res.usage.prompt_tokens + res.usage.completion_tokens);
        }
        if (m?.cachedTokens !== undefined) span.setAttribute("gen_ai.usage.cache_read.input_tokens", m.cachedTokens);
        if (m?.attempts !== undefined) span.setAttribute("shutdown_fixer.request.attempts", m.attempts);
        if (m?.tokensPerSecond !== undefined) span.setAttribute("gen_ai.response.tokens_per_second", m.tokensPerSecond);
        if (m?.promptMs !== undefined) span.setAttribute("shutdown_fixer.server.prompt_ms", m.promptMs);
        if (m?.predictedMs !== undefined) span.setAttribute("shutdown_fixer.server.predicted_ms", m.predictedMs);
        span.setAttribute("shutdown_fixer.response.tool_calls", res.message.tool_calls?.length ?? 0);
        if (m?.toolCallsFromText) span.setAttribute("shutdown_fixer.response.tool_calls_from_text", m.toolCallsFromText);
        if (recordContent) span.setAttribute("gen_ai.output.messages", clip(JSON.stringify(toSentryMessages([res.message]))));
        return res;
      } catch (e) {
        span.setStatus({ code: 2, message: "internal_error" });
        const kind = (e as { kind?: string }).kind;
        span.setAttribute("error.type", kind ? `${(e as Error).name}.${kind}` : (e as Error).name || "Error");
        throw e;
      }
    },
  );
}

export interface ToolSpanResult {
  ok: boolean;
  content: string;
  errorType?: string;
}

/** One tool call as a gen_ai.execute_tool span. A call the tool layer refused is an error span with error.type. */
export async function traceTool(
  call: { id: string; name: string; arguments: string; description?: string },
  run: () => Promise<ToolSpanResult>,
): Promise<ToolSpanResult> {
  return Sentry.startSpan(
    {
      op: "gen_ai.execute_tool",
      name: `execute_tool ${call.name}`,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": call.name,
        "gen_ai.tool.call.id": call.id,
        "gen_ai.tool.type": "function",
        "gen_ai.agent.name": AGENT_NAME,
        ...(call.description ? { "gen_ai.tool.description": call.description } : {}),
        ...(recordContent ? { "gen_ai.tool.call.arguments": clip(call.arguments) } : {}),
      },
    },
    async (span) => {
      const out = await run();
      span.setAttribute("shutdown_fixer.tool.result_chars", out.content.length);
      if (recordContent) span.setAttribute("gen_ai.tool.call.result", clip(out.content));
      if (!out.ok) {
        span.setStatus({ code: 2, message: out.errorType ?? "tool_error" });
        span.setAttribute("error.type", out.errorType ?? "tool_error");
      }
      return out;
    },
  );
}

export interface AgentSpanInfo {
  model: string;
  provider: string;
  tools: readonly ToolSpec[];
}

export interface AgentSpanOutcome {
  stop: string;
  steps: number;
  toolCalls: number;
  usage: { prompt_tokens: number; completion_tokens: number };
  brokenToolCalls: number;
  repeatedToolCalls: number;
  modelError?: string;
}

/** The whole agent run as a gen_ai.invoke_agent span; totals are set when it ends. */
export async function traceAgent<T extends AgentSpanOutcome>(info: AgentSpanInfo, run: () => Promise<T>): Promise<T> {
  return Sentry.startSpan(
    {
      op: "gen_ai.invoke_agent",
      name: `invoke_agent ${AGENT_NAME}`,
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": AGENT_NAME,
        "gen_ai.provider.name": info.provider,
        "gen_ai.request.model": info.model,
        ...(recordContent ? { "gen_ai.tool.definitions": JSON.stringify(info.tools.map((t) => ({ name: t.function.name, description: t.function.description }))) } : {}),
      },
    },
    async (span) => {
      const r = await run();
      span.setAttribute("gen_ai.response.model", info.model);
      span.setAttribute("gen_ai.usage.input_tokens", r.usage.prompt_tokens);
      span.setAttribute("gen_ai.usage.output_tokens", r.usage.completion_tokens);
      span.setAttribute("gen_ai.usage.total_tokens", r.usage.prompt_tokens + r.usage.completion_tokens);
      span.setAttribute("shutdown_fixer.stop", r.stop);
      span.setAttribute("shutdown_fixer.steps", r.steps);
      span.setAttribute("shutdown_fixer.tool_calls", r.toolCalls);
      span.setAttribute("shutdown_fixer.tool_calls.broken", r.brokenToolCalls);
      span.setAttribute("shutdown_fixer.tool_calls.repeated", r.repeatedToolCalls);
      if (r.stop !== "finished") {
        span.setStatus({ code: 2, message: r.stop });
        span.setAttribute("error.type", r.modelError ? r.modelError.split(":")[0]! : r.stop);
      }
      return r;
    },
  );
}

/** A plain pipeline stage (scan, re-proof, repo tests) as a child span. */
export function traceStage<T>(op: string, name: string, attrs: Record<string, string | number | boolean>, run: () => Promise<T>): Promise<T> {
  return Sentry.startSpan({ op, name, attributes: attrs }, () => run());
}

/** Root transaction for one `fix` run; every span above hangs under it and shares one conversation id. */
export function traceFix<T>(repoName: string, conversationId: string, run: () => Promise<T>): Promise<T> {
  return Sentry.startSpan({ op: "shutdown_fixer.fix", name: `fix ${repoName}`, forceTransaction: true, attributes: { "shutdown_fixer.repo": repoName } }, () => {
    Sentry.setConversationId(conversationId);
    return run();
  });
}
