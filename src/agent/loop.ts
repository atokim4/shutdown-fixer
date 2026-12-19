/**
 * The agent loop: ask the model, run the tool calls it makes, feed results back, until it calls `finish`
 * or a budget runs out. Budgets are hard limits, checked before every model call.
 */
import { callTool, toolSpecs, type ToolContext } from "./tools.ts";
import type { ChatModel, Message, Usage } from "./types.ts";

export interface Budget {
  maxSteps: number;
  maxToolCalls: number;
  /** prompt + completion tokens, as reported by the server. Unreported usage counts as 0. */
  maxTokens: number;
}

export const DEFAULT_BUDGET: Budget = { maxSteps: 40, maxToolCalls: 120, maxTokens: 400_000 };

export interface TraceEntry {
  step: number;
  tool: string;
  args: string;
  ok: boolean;
  /** First 300 chars of the result, for the review file. */
  result: string;
}

export type StopReason = "finished" | "max-steps" | "max-tool-calls" | "max-tokens" | "no-tool-call";

export interface AgentRun {
  stop: StopReason;
  steps: number;
  toolCalls: number;
  usage: Usage;
  trace: TraceEntry[];
  messages: Message[];
}

export const SYSTEM_PROMPT = `You fix code that calls APIs and models which shut down in January-February 2027.
You work on a sandbox copy of a git repo through tools. Rules:
- Call list_findings first. Each finding carries the rule, the shutdown date and a dated vendor source. Do not invent rules.
- Change only what a finding needs. Keep the repo's style. Never touch tests to make them pass.
- A model id swap is enough only when swap_is_enough is true; otherwise read the code and change the call itself.
- Every fix needs proof: probe the finding (fail-pass), and when the repo has test commands, add or extend a test that fails on the original code and passes on yours, then run it.
- If you cannot fix or prove a finding, say why in finish.unresolved. An honest unresolved item beats a wrong patch.
- Call finish when done.`;

export function taskPrompt(ctx: ToolContext): string {
  const files = new Set(ctx.findings.map((f) => f.file)).size;
  const tests = Object.keys(ctx.testCommands);
  return [
    `The scanner reported ${ctx.findings.length} findings in ${files} files. Today is ${ctx.today}; the stubs behave as of ${ctx.asOf}.`,
    tests.length ? `Test commands you can run: ${tests.join(", ")}.` : "This repo has no configured test command, so the probe is your proof.",
    "Start with list_findings.",
  ].join("\n");
}

export async function runAgent(model: ChatModel, ctx: ToolContext, budget: Budget = DEFAULT_BUDGET): Promise<AgentRun> {
  const tools = toolSpecs();
  const messages: Message[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: taskPrompt(ctx) },
  ];
  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };
  const trace: TraceEntry[] = [];
  let toolCalls = 0;
  let nudged = false;
  let step = 0;
  const done = (stop: StopReason): AgentRun => ({ stop, steps: step, toolCalls, usage, trace, messages });

  while (true) {
    if (step >= budget.maxSteps) return done("max-steps");
    if (usage.prompt_tokens + usage.completion_tokens >= budget.maxTokens) return done("max-tokens");
    step++;
    const res = await model.complete({ messages, tools });
    if (res.usage) {
      usage.prompt_tokens += res.usage.prompt_tokens;
      usage.completion_tokens += res.usage.completion_tokens;
    }
    messages.push(res.message);
    const calls = res.message.tool_calls ?? [];
    if (!calls.length) {
      if (nudged) return done("no-tool-call");
      nudged = true;
      messages.push({ role: "user", content: "Use the tools. When you are done, call finish with the unresolved findings." });
      continue;
    }
    for (const call of calls) {
      if (toolCalls >= budget.maxToolCalls) {
        // every tool_call id needs an answer or the next request is malformed
        messages.push({ role: "tool", tool_call_id: call.id, content: "error: tool call budget used up" });
        continue;
      }
      toolCalls++;
      const out = await callTool(call.function.name, call.function.arguments, ctx);
      trace.push({ step, tool: call.function.name, args: call.function.arguments.slice(0, 300), ok: out.ok, result: out.content.slice(0, 300) });
      messages.push({ role: "tool", tool_call_id: call.id, content: out.content });
    }
    if (ctx.finished) return done("finished");
    if (toolCalls >= budget.maxToolCalls) return done("max-tool-calls");
  }
}
