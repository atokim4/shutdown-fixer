/**
 * The agent loop: ask the model, run the tool calls it makes, feed results back, until it calls `finish`
 * or a budget runs out. Budgets are hard limits, checked before every model call.
 */
import { traceAgent, traceChat, traceTool } from "../telemetry/sentry.ts";
import { ModelError } from "./client.ts";
import { callTool, toolDescription, toolSpecs, type ToolContext } from "./tools.ts";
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

export type StopReason = "finished" | "max-steps" | "max-tool-calls" | "max-tokens" | "no-tool-call" | "model-error";

export interface AgentRun {
  stop: StopReason;
  steps: number;
  toolCalls: number;
  /** Calls the tool layer refused or that failed (bad JSON, schema, unknown tool, tool error). */
  brokenToolCalls: number;
  /** Calls with the same name and arguments as an earlier call in this run. */
  repeatedToolCalls: number;
  usage: Usage;
  /** Set when stop is "model-error": "ModelError.<kind>: <message>". */
  modelError?: string;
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
  return traceAgent({ model: model.name, provider: model.provider ?? "unknown", tools }, () => loop(model, ctx, budget, tools));
}

async function loop(model: ChatModel, ctx: ToolContext, budget: Budget, tools: ReturnType<typeof toolSpecs>): Promise<AgentRun> {
  const messages: Message[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: taskPrompt(ctx) },
  ];
  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };
  const trace: TraceEntry[] = [];
  let toolCalls = 0;
  let brokenToolCalls = 0;
  let repeatedToolCalls = 0;
  const seen = new Set<string>();
  const refused = new Set<string>();
  let nudged = false;
  let step = 0;
  const done = (stop: StopReason): AgentRun => ({ stop, steps: step, toolCalls, brokenToolCalls, repeatedToolCalls, usage, trace, messages });

  while (true) {
    if (step >= budget.maxSteps) return done("max-steps");
    if (usage.prompt_tokens + usage.completion_tokens >= budget.maxTokens) return done("max-tokens");
    step++;
    let res;
    try {
      res = await traceChat({ model: model.name, provider: model.provider ?? "unknown", step, messages, tools }, () => model.complete({ messages, tools }));
    } catch (e) {
      // A dead or slow model ends the run, not the work: the edits made so far still get re-proved and reported.
      // (Seen in a trace: a 4B model timed out on its 11th request and the thrown error discarded a fix it had
      // already proven fail-pass.)
      if (!(e instanceof ModelError)) throw e;
      return { ...done("model-error"), modelError: `ModelError.${e.kind}: ${e.message}` };
    }
    if (res.usage) {
      usage.prompt_tokens += res.usage.prompt_tokens;
      usage.completion_tokens += res.usage.completion_tokens;
    }
    messages.push(res.message);
    const calls = res.message.tool_calls ?? [];
    if (!calls.length) {
      if (nudged) return done("no-tool-call");
      nudged = true;
      messages.push({
        role: "user",
        content:
          res.finishReason === "length"
            ? "Your reply hit the output limit before any tool call. Do not restate the findings. Reply with one tool call only."
            : "Use the tools. When you are done, call finish with the unresolved findings.",
      });
      continue;
    }
    for (const call of calls) {
      if (toolCalls >= budget.maxToolCalls) {
        // every tool_call id needs an answer or the next request is malformed
        messages.push({ role: "tool", tool_call_id: call.id, content: "error: tool call budget used up" });
        continue;
      }
      toolCalls++;
      const key = `${call.function.name}\u0000${call.function.arguments}`;
      if (seen.has(key)) repeatedToolCalls++;
      seen.add(key);
      const desc = toolDescription(call.function.name);
      const out = await traceTool(
        { id: call.id, name: call.function.name, arguments: call.function.arguments, ...(desc ? { description: desc } : {}) },
        () => callTool(call.function.name, call.function.arguments, ctx),
      );
      if (!out.ok) {
        brokenToolCalls++;
        // A refused call sent again unchanged gets the same refusal; say so, or small models loop on it.
        if (refused.has(key)) out.content += "\nYou already sent this exact call and it was refused. Change the arguments or do something else.";
        refused.add(key);
      }
      trace.push({ step, tool: call.function.name, args: call.function.arguments.slice(0, 300), ok: out.ok, result: out.content.slice(0, 300) });
      messages.push({ role: "tool", tool_call_id: call.id, content: out.content });
    }
    if (ctx.finished) return done("finished");
    if (toolCalls >= budget.maxToolCalls) return done("max-tool-calls");
  }
}
