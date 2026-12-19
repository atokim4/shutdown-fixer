import { afterEach, describe, expect, it } from "vitest";
import { ModelError, NEBIUS_BASE_URL, OpenAICompatibleModel, modelFromEnv, normaliseMessage } from "../src/agent/client.ts";
import { listen, type Listening } from "../src/stubs/server.ts";

let server: Listening | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** A fake OpenAI-compatible server that answers from a queue and records requests. */
async function fake(answers: (() => Response)[]) {
  const seen: { auth: string | null; body: Record<string, unknown>; path: string }[] = [];
  server = await listen(async (req) => {
    seen.push({ auth: req.headers.get("authorization"), body: (await req.json()) as Record<string, unknown>, path: new URL(req.url).pathname });
    const next = answers.shift();
    return next ? next() : new Response("no more answers", { status: 500 });
  });
  return { url: server.url + "/v1/", seen };
}

const ok = (message: unknown, usage = { prompt_tokens: 7, completion_tokens: 3 }) => () =>
  new Response(JSON.stringify({ choices: [{ message, finish_reason: "tool_calls" }], usage }), { headers: { "content-type": "application/json" } });

const noSleep = async () => {};

describe("OpenAICompatibleModel", () => {
  it("posts messages and tools with a bearer key and parses tool calls", async () => {
    const f = await fake([ok({ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "list_findings", arguments: "{}" } }] })]);
    const m = new OpenAICompatibleModel({ baseURL: f.url, apiKey: "k", model: "meta-llama/x", sleep: noSleep });
    const tools = [{ type: "function" as const, function: { name: "list_findings", description: "d", parameters: { type: "object" } } }];
    const r = await m.complete({ messages: [{ role: "user", content: "hi" }], tools });
    expect(f.seen[0]).toMatchObject({ auth: "Bearer k", path: "/v1/chat/completions", body: { model: "meta-llama/x", tool_choice: "auto", temperature: 0 } });
    expect((f.seen[0]!.body.tools as unknown[]).length).toBe(1);
    expect(r.message.tool_calls?.[0]?.function.name).toBe("list_findings");
    expect(r.usage).toEqual({ prompt_tokens: 7, completion_tokens: 3 });
  });

  it("retries 429 and 5xx, then succeeds", async () => {
    const f = await fake([() => new Response("slow down", { status: 429 }), () => new Response("oops", { status: 503 }), ok({ role: "assistant", content: "done" })]);
    const m = new OpenAICompatibleModel({ baseURL: f.url, apiKey: "k", model: "x", sleep: noSleep });
    const r = await m.complete({ messages: [], tools: [] });
    expect(r.message.content).toBe("done");
    expect(f.seen).toHaveLength(3);
  });

  it("gives up after maxRetries", async () => {
    const f = await fake([() => new Response("x", { status: 500 }), () => new Response("x", { status: 500 })]);
    const m = new OpenAICompatibleModel({ baseURL: f.url, apiKey: "k", model: "x", maxRetries: 1, sleep: noSleep });
    await expect(m.complete({ messages: [], tools: [] })).rejects.toMatchObject({ status: 500 });
  });

  it("does not retry a 400 and shows the server's message", async () => {
    const f = await fake([() => new Response('{"error":"bad tool schema"}', { status: 400 })]);
    const m = new OpenAICompatibleModel({ baseURL: f.url, apiKey: "k", model: "x", sleep: noSleep });
    await expect(m.complete({ messages: [], tools: [] })).rejects.toThrow(/400.*bad tool schema/);
    expect(f.seen).toHaveLength(1);
  });

  it("rejects a non-JSON 200 and a body without choices", async () => {
    const f = await fake([() => new Response("<html>"), () => new Response("{}")]);
    const m = new OpenAICompatibleModel({ baseURL: f.url, apiKey: "k", model: "x", sleep: noSleep });
    await expect(m.complete({ messages: [], tools: [] })).rejects.toThrow(/not JSON/);
    await expect(m.complete({ messages: [], tools: [] })).rejects.toThrow(/no choices/);
  });

  it("retries network errors", async () => {
    let calls = 0;
    const fetchFail: typeof fetch = async () => {
      calls++;
      throw new TypeError("fetch failed");
    };
    const m = new OpenAICompatibleModel({ baseURL: "http://127.0.0.1:9/v1", apiKey: "k", model: "x", maxRetries: 2, fetch: fetchFail, sleep: noSleep });
    await expect(m.complete({ messages: [], tools: [] })).rejects.toThrow(/network error/);
    expect(calls).toBe(3);
  });

  it("does not retry a request that timed out", async () => {
    let calls = 0;
    const slow: typeof fetch = async () => {
      calls++;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    const m = new OpenAICompatibleModel({ baseURL: "http://127.0.0.1:9/v1", apiKey: "k", model: "x", timeoutMs: 5000, fetch: slow, sleep: noSleep });
    const err = await m.complete({ messages: [], tools: [] }).catch((e: ModelError) => e);
    expect(err).toMatchObject({ kind: "timeout", message: "timed out after 5 s" });
    expect(calls).toBe(1);
  });

  it("caps output at 1024 tokens unless told otherwise", async () => {
    const f = await fake([ok({ role: "assistant", content: "x" }), ok({ role: "assistant", content: "x" })]);
    await new OpenAICompatibleModel({ baseURL: f.url, apiKey: "k", model: "x" }).complete({ messages: [], tools: [] });
    await new OpenAICompatibleModel({ baseURL: f.url, apiKey: "k", model: "x", maxTokens: 64 }).complete({ messages: [], tools: [] });
    expect(f.seen.map((s) => s.body.max_tokens)).toEqual([1024, 64]);
  });

  it("recovers tool calls written as text and reports llama.cpp timings", async () => {
    const body = {
      id: "chatcmpl-1",
      model: "qwen2.5-coder-3b-instruct-q4_k_m",
      choices: [{ message: { role: "assistant", content: '```json\n{"name": "list_findings", "arguments": {"offset": 0}}\n```' }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1416, completion_tokens: 22, prompt_tokens_details: { cached_tokens: 1415 } },
      timings: { cache_n: 1415, prompt_ms: 26864.9, predicted_ms: 1375.9, predicted_per_second: 15.26 },
    };
    const tools = [{ type: "function" as const, function: { name: "list_findings", description: "d", parameters: { type: "object" } } }];
    const f = await fake([() => Response.json(body), () => Response.json(body)]);
    const r = await new OpenAICompatibleModel({ baseURL: f.url, apiKey: "k", model: "x" }).complete({ messages: [], tools });
    expect(r.message).toEqual({ role: "assistant", content: null, tool_calls: [{ id: "text_0_0", type: "function", function: { name: "list_findings", arguments: '{"offset":0}' } }] });
    expect(r.meta).toEqual({ attempts: 1, responseModel: "qwen2.5-coder-3b-instruct-q4_k_m", responseId: "chatcmpl-1", cachedTokens: 1415, tokensPerSecond: 15.26, promptMs: 26865, predictedMs: 1376, toolCallsFromText: 1 });
    const off = await new OpenAICompatibleModel({ baseURL: f.url, apiKey: "k", model: "x", recoverTextToolCalls: false }).complete({ messages: [], tools });
    expect(off.message.tool_calls).toBeUndefined();
  });

  it("refuses to start without a key or a model", () => {
    expect(() => new OpenAICompatibleModel({ baseURL: "x", apiKey: "", model: "m" })).toThrow(ModelError);
    expect(() => new OpenAICompatibleModel({ baseURL: "x", apiKey: "k", model: "" })).toThrow(/model/);
  });
});

describe("normaliseMessage", () => {
  it("accepts object arguments, missing ids and missing type", () => {
    const m = normaliseMessage({ content: null, tool_calls: [{ function: { name: "probe", arguments: { finding: 1 } } } as never] }, 4);
    expect(m.tool_calls?.[0]).toEqual({ id: "call_4_0", type: "function", function: { name: "probe", arguments: '{"finding":1}' } });
  });
  it("drops an empty tool_calls list", () => {
    expect(normaliseMessage({ content: "hi", tool_calls: [] }, 0)).toEqual({ role: "assistant", content: "hi" });
  });
  it("rejects a tool call without a name", () => {
    expect(() => normaliseMessage({ tool_calls: [{ function: {} } as never] }, 0)).toThrow(/no function name/);
  });
});

describe("modelFromEnv", () => {
  it("defaults to Nebius Token Factory", () => {
    const m = modelFromEnv({ NEBIUS_API_KEY: "k", SHUTDOWN_FIXER_MODEL: "Qwen/Qwen3-Coder" });
    expect(m.name).toBe("Qwen/Qwen3-Coder");
    expect(NEBIUS_BASE_URL).toBe("https://api.tokenfactory.nebius.com/v1/");
  });
  it("needs a key", () => {
    expect(() => modelFromEnv({ SHUTDOWN_FIXER_MODEL: "m" })).toThrow(/API key/);
  });
});
