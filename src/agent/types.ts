/** OpenAI chat-completions wire types, only the parts the loop uses. Any OpenAI-compatible server speaks these. */

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type AssistantMessage = Extract<Message, { role: "assistant" }>;

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
}

export interface ChatRequest {
  messages: readonly Message[];
  tools: readonly ToolSpec[];
}

/** What the server said about the request besides the message: for traces, not for the loop's logic. */
export interface ResponseMeta {
  responseModel?: string;
  responseId?: string;
  /** Prompt tokens the server served from its cache (OpenAI prompt_tokens_details, llama.cpp timings.cache_n). */
  cachedTokens?: number;
  /** HTTP attempts it took, 1 when nothing was retried. */
  attempts?: number;
  tokensPerSecond?: number;
  promptMs?: number;
  predictedMs?: number;
  /** Tool calls recovered from the message text because the server returned none. */
  toolCallsFromText?: number;
}

export interface ChatResponse {
  message: AssistantMessage;
  usage?: Usage;
  finishReason?: string;
  meta?: ResponseMeta;
}

/** A chat model with tool calling. The real client and the deterministic stub both implement it. */
export interface ChatModel {
  readonly name: string;
  /** gen_ai.provider.name in traces; unset means unknown. */
  readonly provider?: string;
  complete(req: ChatRequest): Promise<ChatResponse>;
}
