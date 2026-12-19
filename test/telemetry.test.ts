/**
 * The traces themselves, checked on the wire: a real `fixRepo` run with Sentry pointed at the local envelope sink.
 * No sentry.io account and no network; the SDK builds and sends real envelopes and the sink parses them.
 */
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatModel, ChatRequest, ChatResponse, ToolCall } from "../src/agent/types.ts";
import { fixRepo, type FixResult } from "../src/fix.ts";
import { closeTelemetry, initTelemetry, toSentryMessages } from "../src/telemetry/sentry.ts";
import { parseEnvelope, renderTree, spansOf, startSink, traceTotals, type CapturedSpan, type RunningSink } from "../src/telemetry/sink.ts";

const NODE_APP = join(import.meta.dirname, "fixtures/repos/node-app");

/** Plays a fixed conversation, including the mistakes the traced 3B model made. */
class Scripted implements ChatModel {
  readonly name = "scripted-3b";
  readonly provider = "llama.cpp";
  private step = 0;
  async complete(req: ChatRequest): Promise<ChatResponse> {
    const n = this.step++;
    const usage = { prompt_tokens: 1000 + 100 * n, completion_tokens: 20 };
    const call = (name: string, args: string): ChatResponse => ({
      message: { role: "assistant", content: null, tool_calls: [{ id: `c${n}`, type: "function", function: { name, arguments: args } } as ToolCall] },
      usage,
      finishReason: "tool_calls",
      meta: { attempts: 1, cachedTokens: 900 + 100 * n, responseModel: "scripted-3b" },
    });
    if (n === 0) return call("list_findings", "{}");
    if (n === 1) return call("probe", '{"finding": 0'); // broken JSON
    if (n === 2) return call("finish", '{"summary": "all good", "unresolved": []}'); // false all-clear, refused
    const last = req.messages.at(-1);
    const ready = last && last.role === "tool" ? last.content.trim().split("\n").at(-1)! : "[]";
    return call("finish", JSON.stringify({ summary: "nothing fixed", unresolved: JSON.parse(ready) }));
  }
}

let sink: RunningSink;
let result: FixResult;
let spans: CapturedSpan[];

beforeAll(async () => {
  sink = await startSink();
  expect(initTelemetry({ dsn: sink.dsn, environment: "test" }, {})).toBe(true);
  result = await fixRepo(NODE_APP, { model: new Scripted(), today: "2026-12-19", conversationId: "conv-test-1" });
  await closeTelemetry();
  spans = spansOf(sink.envelopes);
}, 60_000);
afterAll(() => sink.close());

const byOp = (op: string) => spans.filter((s) => s.op === op);
const one = (op: string) => {
  const list = byOp(op);
  expect(list).toHaveLength(1);
  return list[0]!;
};

describe("agent trace on the wire", () => {
  it("runs the scripted conversation to an honest finish", () => {
    expect(result.agent.stop).toBe("finished");
    expect(result.agent.brokenToolCalls).toBe(2);
    expect(result.agent.unresolved.length).toBe(result.scan.findings.length);
  });

  it("nests fix > invoke_agent > chat / execute_tool", () => {
    const fix = one("shutdown_fixer.fix");
    const agent = one("gen_ai.invoke_agent");
    expect(agent.parent_span_id).toBe(fix.span_id);
    expect(one("shutdown_fixer.scan").parent_span_id).toBe(fix.span_id);
    expect(one("shutdown_fixer.reprove").parent_span_id).toBe(fix.span_id);
    const chats = byOp("gen_ai.chat");
    const tools = byOp("gen_ai.execute_tool");
    expect(chats).toHaveLength(4);
    expect(tools.map((t) => t.name)).toEqual(["execute_tool list_findings", "execute_tool probe", "execute_tool finish", "execute_tool finish"]);
    for (const s of [...chats, ...tools]) expect(s.parent_span_id).toBe(agent.span_id);
    expect(new Set(spans.map((s) => s.trace_id)).size).toBe(1);
    expect(renderTree(spans).split("\n")[0]).toMatch(/^shutdown_fixer\.fix {2}fix node-app/);
  });

  it("puts token usage on chat spans and the totals on invoke_agent", () => {
    const chats = byOp("gen_ai.chat");
    expect(chats.map((c) => Number(c.attributes["gen_ai.usage.input_tokens"]))).toEqual([1000, 1100, 1200, 1300]);
    expect(chats[1]!.attributes).toMatchObject({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "llama.cpp",
      "gen_ai.request.model": "scripted-3b",
      "gen_ai.response.model": "scripted-3b",
      "gen_ai.usage.output_tokens": 20,
      "gen_ai.usage.total_tokens": 1120,
      "gen_ai.usage.cache_read.input_tokens": 1000,
    });
    expect(one("gen_ai.invoke_agent").attributes).toMatchObject({
      "gen_ai.agent.name": "shutdown-fixer",
      "gen_ai.usage.input_tokens": 4600,
      "gen_ai.usage.output_tokens": 80,
      "shutdown_fixer.stop": "finished",
      "shutdown_fixer.tool_calls.broken": 2,
    });
  });

  it("marks broken tool calls as errors with a low-cardinality error.type", () => {
    const [list, probe, refused, done] = byOp("gen_ai.execute_tool");
    expect(list!.status).toBe("ok");
    expect(probe!.status).not.toBe("ok");
    expect(probe!.attributes["error.type"]).toBe("invalid_json");
    expect(refused!.attributes["error.type"]).toBe("tool_error");
    expect(String(refused!.attributes["gen_ai.tool.call.result"])).toMatch(/^error: finish refused/);
    expect(done!.status).toBe("ok");
  });

  it("records messages in Sentry's parts format and one conversation id", () => {
    const chat = byOp("gen_ai.chat")[1]!;
    const input = JSON.parse(String(chat.attributes["gen_ai.input.messages"]));
    expect(input.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(input[1].parts[0]).toEqual({ type: "tool_call", id: "c0", name: "list_findings", arguments: {} });
    expect(input[2].parts[0]).toMatchObject({ type: "tool_call_response", id: "c0", name: "list_findings" });
    expect(String(chat.attributes["gen_ai.system_instructions"])).toMatch(/^You fix code/);
    const ids = new Set(spans.filter((s) => s.op?.startsWith("gen_ai.")).map((s) => s.attributes["gen_ai.conversation.id"]));
    expect([...ids]).toEqual(["conv-test-1"]);
  });
});

describe("traceTotals", () => {
  it("sums tokens and tool-call health from the same spans Sentry gets", () => {
    const t = traceTotals(spans);
    expect(t).toMatchObject({ chats: 4, chatErrors: 0, inputTokens: 4600, cachedTokens: 4200, outputTokens: 80, toolCalls: 4, brokenToolCalls: 2, stop: "finished" });
    expect(t.repeatedToolCalls).toBe(0);
    expect(t.seconds).toBeGreaterThan(0);
  });

  it("counts a repeat only when name and arguments match an earlier call", () => {
    const span = (id: string, start: number, args: string): CapturedSpan => ({
      span_id: id, parent_span_id: "root", trace_id: "t", op: "gen_ai.execute_tool", name: "execute_tool probe", status: "ok", start, end: start + 1,
      attributes: { "gen_ai.tool.name": "probe", "gen_ai.tool.call.arguments": args },
    });
    const root: CapturedSpan = { span_id: "root", parent_span_id: null, trace_id: "t", op: "x", name: "x", status: "ok", start: 0, end: 12.34, attributes: {} };
    const t = traceTotals([root, span("a", 1, '{"finding":0}'), span("b", 2, '{"finding":1}'), span("c", 3, '{"finding":0}')]);
    expect(t).toMatchObject({ toolCalls: 3, repeatedToolCalls: 1, seconds: 12.3, stop: null });
  });
});

describe("toSentryMessages", () => {
  it("keeps unparsable tool arguments as text", () => {
    const out = toSentryMessages([{ role: "assistant", content: null, tool_calls: [{ id: "x", type: "function", function: { name: "probe", arguments: "{bad" } }] }]);
    expect(out[0]!.parts[0]).toEqual({ type: "tool_call", id: "x", name: "probe", arguments: "{bad" });
  });
});

describe("parseEnvelope", () => {
  it("honours item length and newline-delimited items", () => {
    const payload = '{"a":"x\\ny"}';
    const raw = Buffer.from(`{"event_id":"1"}\n{"type":"span","length":${Buffer.byteLength(payload)}}\n${payload}\n{"type":"client_report"}\n{"b":2}\n`);
    const env = parseEnvelope(raw);
    expect(env.items.map((i) => [i.type, i.payload])).toEqual([
      ["span", { a: "x\ny" }],
      ["client_report", { b: 2 }],
    ]);
  });
});
