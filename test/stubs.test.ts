import Anthropic from "@anthropic-ai/sdk";
import OpenAI, { toFile } from "openai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rejectsSampling, samplingRemovedForAll } from "../src/stubs/claude-models.ts";
import { createLlmStub } from "../src/stubs/llm.ts";
import { startLlmStub, startSalesforceStub, type RunningLlmStub } from "../src/stubs/server.ts";

let s: RunningLlmStub;
let openai: OpenAI;
let claude: Anthropic;

beforeAll(async () => {
  s = await startLlmStub();
  openai = new OpenAI({ apiKey: "sk-stub", baseURL: s.openaiBaseUrl, maxRetries: 0 });
  claude = new Anthropic({ apiKey: "sk-ant-stub", baseURL: s.anthropicBaseUrl, maxRetries: 0 });
});
afterAll(() => s.close());

const audio = () => toFile(Buffer.from("RIFF0000WAVE"), "a.wav", { type: "audio/wav" });

describe("claude model rules", () => {
  it.each([
    ["claude-opus-4-7", true],
    ["claude-opus-5-5", true],
    ["claude-sonnet-5", true],
    ["claude-fable-5-2", true],
    ["anthropic.claude-opus-5-5", true],
    ["claude/claude-opus-5-5", true],
    ["claude-opus-4-6", false],
    ["claude-opus-4-5-20251101", false],
    ["claude-haiku-4-5", false],
    ["gpt-4o", false],
  ])("%s rejects sampling: %s", (model, expected) => {
    expect(rejectsSampling(model)).toBe(expected);
  });

  it("treats API version 2026-10-21 and later as removed for all models", () => {
    expect(samplingRemovedForAll("2026-10-21")).toBe(true);
    expect(samplingRemovedForAll("2023-06-01")).toBe(false);
    expect(samplingRemovedForAll(null)).toBe(false);
  });
});

describe("OpenAI stub through the official SDK", () => {
  it("404s a retired chat model with model_not_found", async () => {
    const err = await openai.chat.completions.create({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenAI.NotFoundError);
    expect((err as InstanceType<typeof OpenAI.NotFoundError>).code).toBe("model_not_found");
  });

  it("answers the replacement model", async () => {
    const r = await openai.chat.completions.create({ model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] });
    expect(r.choices[0]!.message.content).toBe("stub ok");
  });

  it("404s tts-1 on /v1/audio/speech", async () => {
    const err = await openai.audio.speech.create({ model: "tts-1", voice: "alloy", input: "hi" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenAI.NotFoundError);
  });

  it("404s whisper-1 and accepts gpt-transcribe with json", async () => {
    await expect(openai.audio.transcriptions.create({ model: "whisper-1", file: await audio() })).rejects.toBeInstanceOf(OpenAI.NotFoundError);
    const ok = await openai.audio.transcriptions.create({ model: "gpt-transcribe", file: await audio() });
    expect(ok.text).toBe("stub transcript");
  });

  it("400s verbose_json and timestamp granularities on gpt-transcribe", async () => {
    await expect(openai.audio.transcriptions.create({ model: "gpt-transcribe", file: await audio(), response_format: "verbose_json" })).rejects.toBeInstanceOf(OpenAI.BadRequestError);
    await expect(
      openai.audio.transcriptions.create({ model: "gpt-transcribe", file: await audio(), timestamp_granularities: ["word"] } as never),
    ).rejects.toBeInstanceOf(OpenAI.BadRequestError);
  });

  it("records what arrived on the wire, so a probe can tell language from languages[]", async () => {
    const before = s.stub.requests.length;
    await openai.audio.transcriptions.create({ model: "gpt-transcribe", file: await audio(), language: "en" });
    const rec = s.stub.requests.at(-1)!;
    expect(s.stub.requests.length).toBe(before + 1);
    expect(rec.fields.language).toBe("en");
    expect(rec.ruleId).toBe("OAI-TRANSCRIBE-LANGUAGES");
    expect(rec.fields.file).toMatch(/^<file a\.wav/);
  });

  it("rejects language plus languages[] together", async () => {
    const form = new FormData();
    form.set("model", "gpt-transcribe");
    form.set("file", new Blob(["x"]), "a.wav");
    form.set("language", "en");
    form.append("languages[]", "en");
    const r = await fetch(`${s.openaiBaseUrl}/audio/transcriptions`, { method: "POST", body: form });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { param: string } }).error.param).toBe("language");
  });

  it("collects repeated languages[] parts into an array", async () => {
    const form = new FormData();
    form.set("model", "gpt-transcribe");
    form.set("file", new Blob(["x"]), "a.wav");
    form.append("languages[]", "en");
    form.append("languages[]", "zh");
    const r = await fetch(`${s.openaiBaseUrl}/audio/transcriptions`, { method: "POST", body: form });
    expect(await r.json()).toMatchObject({ languages: ["en", "zh"], ignored: [] });
  });

  it("404s the translations endpoint", async () => {
    await expect(openai.audio.translations.create({ model: "gpt-transcribe", file: await audio() })).rejects.toBeInstanceOf(OpenAI.NotFoundError);
  });

  it("returns JSON errors for bad JSON and a missing model", async () => {
    const bad = await fetch(`${s.openaiBaseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    expect(bad.status).toBe(400);
    const missing = await fetch(`${s.openaiBaseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(((await missing.json()) as { error: { param: string } }).error.param).toBe("model");
  });
});

describe("Anthropic stub through the official SDK", () => {
  const msg = { max_tokens: 16, messages: [{ role: "user" as const, content: "hi" }] };

  it("404s claude-opus-4-5 with not_found_error", async () => {
    const err = await claude.messages.create({ model: "claude-opus-4-5", ...msg }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Anthropic.NotFoundError);
  });

  it("answers claude-opus-5-5 without sampling params", async () => {
    const r = await claude.messages.create({ model: "claude-opus-5-5", ...msg });
    expect(r.content[0]).toMatchObject({ type: "text", text: "stub ok" });
  });

  it("400s temperature on claude-opus-5-5 (raw fetch: SDK 1.x no longer types it)", async () => {
    const r = await fetch(`${s.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-opus-5-5", temperature: 0.2, ...msg }),
    });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ type: "error", error: { type: "invalid_request_error" } });
  });

  it("allows the default temperature on old API versions but not on 2026-10-21", async () => {
    const send = (version: string) =>
      fetch(`${s.anthropicBaseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": version },
        body: JSON.stringify({ model: "claude-opus-5-5", temperature: 1, ...msg }),
      });
    expect((await send("2023-06-01")).status).toBe(200);
    expect((await send("2026-10-21")).status).toBe(400);
  });

  it("handles the Vertex URL shape", async () => {
    const base = `${s.anthropicBaseUrl}/v1/projects/p/locations/us-east5/publishers/anthropic/models`;
    const body = JSON.stringify({ anthropic_version: "vertex-2023-10-16", temperature: 0.2, ...msg });
    const retired = await fetch(`${base}/claude-opus-4-5@20251101:rawPredict`, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(retired.status).toBe(404);
    const sampling = await fetch(`${base}/claude-opus-5-5:streamRawPredict`, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(sampling.status).toBe(400);
  });
});

describe("asOf", () => {
  it("lets a model through before its shutdown day", async () => {
    const early = createLlmStub({ asOf: "2027-01-13" });
    const post = (model: string) =>
      early.handle(new Request("http://x/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [] }) }));
    expect((await post("gpt-4o")).status).toBe(200);
    early.asOf = "2027-01-14";
    expect((await post("gpt-4o")).status).toBe(404);
  });
});

describe("Salesforce stub (sf-auth-cutover engine)", () => {
  it("rejects the password grant with invalid_grant and serves client credentials", async () => {
    const sf = await startSalesforceStub({
      clients: { app1: { secret: "s3cret", runAsUser: "api@example.test" } },
      users: { "api@example.test": { password: "pw", userId: "005000000000001" } },
    });
    try {
      const pw = await fetch(`${sf.myDomainUrl}/services/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "password", client_id: "app1", client_secret: "s3cret", username: "api@example.test", password: "pw" }),
      });
      expect(pw.status).toBe(400);
      expect(await pw.json()).toMatchObject({ error: "invalid_grant" });
      const cc = await fetch(`${sf.myDomainUrl}/services/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: "app1", client_secret: "s3cret" }),
      });
      expect(cc.status).toBe(200);
      expect(await cc.json()).toHaveProperty("access_token");
    } finally {
      await sf.close();
    }
  });
});
