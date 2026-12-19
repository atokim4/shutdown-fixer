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

export interface ChatResponse {
  message: AssistantMessage;
  usage?: Usage;
  finishReason?: string;
}

/** A chat model with tool calling. The real client and the deterministic stub both implement it. */
export interface ChatModel {
  readonly name: string;
  complete(req: ChatRequest): Promise<ChatResponse>;
}
