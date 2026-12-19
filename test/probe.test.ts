import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Finding } from "../src/detect/types.ts";
import { detectOwn } from "../src/detect/own.ts";
import { applyEdits } from "../src/patch/diff.ts";
import { buildProbe, proveFinding, type ProbeTarget } from "../src/proof/probe.ts";
import { getRule } from "../src/registry/rules.ts";
import { startLlmStub, type RunningLlmStub } from "../src/stubs/server.ts";

let stub: RunningLlmStub;
let target: ProbeTarget;
beforeAll(async () => {
  stub = await startLlmStub({ asOf: "2027-03-01" });
  target = { baseUrl: stub.url, requests: () => stub.stub.requests };
});
afterAll(() => stub.close());

const fixAll = (path: string, text: string) => {
  const fs = detectOwn({ path, text });
  return { findings: fs, after: applyEdits(text, fs.filter((f) => f.edit).map((f) => f.edit!)) };
};

describe("buildProbe", () => {
  it("sends only the model id for model rules, on the endpoint the rule lives on", () => {
    const speech = buildProbe(getRule("OAI-2027-01-06-TTS"), `m = "tts-1"`, 1, 6);
    expect(speech).toMatchObject({ path: "/v1/audio/speech", body: { model: "tts-1" } });
    const stt = buildProbe(getRule("OAI-2027-02-26-TRANSCRIBE"), `m = "whisper-1"`, 1, 6);
    expect(stt).toMatchObject({ path: "/v1/audio/transcriptions", multipart: true, body: { model: "whisper-1" } });
    const img = buildProbe(getRule("OAI-2027-02-10-IMAGE2"), `m = "gpt-image-2"`, 1, 6);
    expect(img).toMatchObject({ path: "/v1/images/generations" });
    const chat = buildProbe(getRule("OAI-2027-01-14-GPT4O"), `m = "gpt-4o"`, 1, 6);
    expect(chat).toMatchObject({ path: "/v1/chat/completions" });
    const claude = buildProbe(getRule("ANT-2027-01-22-OPUS45"), `m = "claude-opus-4-5"`, 1, 6);
    expect(claude).toMatchObject({ path: "/v1/messages", headers: { "anthropic-version": "2023-06-01" } });
  });

  it("aims a sampling probe at the model the code moves to", () => {
    const t = `client.messages.create({ model: "claude-opus-4-5", temperature: 0.2 })`;
    const p = buildProbe(getRule("ANT-SAMPLING-400"), t, 1, t.indexOf("temperature") + 1);
    expect(p).toMatchObject({ body: { model: "claude-opus-5-5", temperature: 0.2 } });
  });

  it("stands in a value for a sampling param that is a variable", () => {
    const t = `client.messages.create({ model: "claude-opus-5-5", temperature: opts.temp })`;
    expect(buildProbe(getRule("ANT-SAMPLING-400"), t, 1, 1)).toMatchObject({ body: { temperature: 0.5 } });
  });

  it("isolates the transcription rules from each other", () => {
    const t = `client.audio.transcriptions.create(model="gpt-transcribe", language="de", response_format="verbose_json")`;
    const lang = buildProbe(getRule("OAI-TRANSCRIBE-LANGUAGES"), t, 1, 1);
    const fmt = buildProbe(getRule("OAI-TRANSCRIBE-RESPONSE-FORMAT"), t, 1, 1);
    expect(lang).toMatchObject({ body: { language: "de" } });
    expect(lang).not.toHaveProperty("body.response_format");
    expect(fmt).toMatchObject({ body: { response_format: "verbose_json" } });
    expect(fmt).not.toHaveProperty("body.language");
  });

  it("probes voices on a Realtime session", () => {
    const t = `speak(voice="nova")`;
    expect(buildProbe(getRule("OAI-REALTIME-LEGACY-VOICE"), t, 1, t.indexOf("nova") + 1)).toMatchObject({
      path: "/v1/realtime/client_secrets",
      body: { session: { audio: { output: { voice: "nova" } } } },
    });
  });

  it("says plainly when it has no probe", () => {
    expect(buildProbe(getRule("SF-2027-02-20-PASSWORD-OAUTH"), "conn.login(u, p)", 1, 1)).toHaveProperty("skipped");
    expect(buildProbe(getRule("OAI-2027-01-14-GPT4O"), "model = pick()", 1, 1)).toHaveProperty("skipped");
  });
});

describe("proveFinding verdicts against the stub", () => {
  it("fail-pass for a model swap", async () => {
    const text = `client.chat.completions.create(model="gpt-4o", messages=m)`;
    const { findings, after } = fixAll("a.py", text);
    const p = await proveFinding(target, findings[0]!, text, after);
    expect(p.verdict).toBe("fail-pass");
    expect(p.before).toMatchObject({ status: 404, code: "model_not_found" });
    expect(p.after).toMatchObject({ status: 200 });
  });

  it("fail-pass for a dropped temperature line", async () => {
    const text = `client.messages.create({\n  model: "claude-opus-5-5",\n  temperature: 0.7,\n  max_tokens: 5,\n})`;
    const { findings, after } = fixAll("a.ts", text);
    const f = findings.find((x) => x.ruleId === "ANT-SAMPLING-400")!;
    const p = await proveFinding(target, f, text, after);
    expect(p.verdict).toBe("fail-pass");
    expect(p.before).toMatchObject({ status: 400 });
  });

  it("does not prove temperature=None as a removal (seen in a traced 4B run)", async () => {
    const text = `client.messages.create(\n    model="claude-opus-5-5",\n    temperature=0.2,\n    max_tokens=64,\n)`;
    const f = detectOwn({ path: "a.py", text }).find((x) => x.ruleId === "ANT-SAMPLING-400")!;
    const nulled = text.replace("temperature=0.2,", "temperature=None, top_p=None, top_k=None,");
    const p = await proveFinding(target, f, text, nulled);
    expect(p.verdict).not.toBe("fail-pass");
    expect(p.after).toMatchObject({ status: 400 });
    const removed = text.replace("    temperature=0.2,\n", "");
    expect((await proveFinding(target, f, text, removed)).verdict).toBe("fail-pass");
  });

  it("fail-pass for a legacy voice swapped to a Realtime voice", async () => {
    const text = `session.update({ type: "realtime", voice: "fable" })`;
    const { findings, after } = fixAll("rt.ts", text);
    const f = findings.find((x) => x.ruleId === "OAI-REALTIME-LEGACY-VOICE")!;
    expect((await proveFinding(target, f, text, after)).verdict).toBe("fail-pass");
  });

  it("unpatched when the file changed but this call did not", async () => {
    const text = `a = "gpt-4o"\nclient.audio.transcriptions.create(model="gpt-transcribe", response_format="verbose_json")`;
    const { findings, after } = fixAll("b.py", text);
    const f = findings.find((x) => x.ruleId === "OAI-TRANSCRIBE-RESPONSE-FORMAT")!;
    expect(f.edit).toBeUndefined();
    expect((await proveFinding(target, f, text, after)).verdict).toBe("unpatched");
  });

  it("unpatched when no patch was applied at all", async () => {
    const text = `m = "anthropic.claude-opus-4-5-20251101-v1:0"`;
    const f = detectOwn({ path: "c.py", text })[0]!;
    expect((await proveFinding(target, f, text, null)).verdict).toBe("unpatched");
  });

  it("still-failing when the patch changed the call into another broken call", async () => {
    const text = `x = "gpt-4o"`;
    const f = detectOwn({ path: "d.py", text })[0]!;
    expect((await proveFinding(target, f, text, `x = "gpt-4o-mini"`)).verdict).toBe("still-failing");
  });

  it("passes-without-fix when the stub date is before the shutdown", async () => {
    const early = await startLlmStub({ asOf: "2026-12-20" });
    try {
      const text = `x = "claude-opus-4-5"`;
      const f = detectOwn({ path: "e.py", text })[0]!;
      const p = await proveFinding({ baseUrl: early.url, requests: () => early.stub.requests }, f, text, `x = "claude-opus-5-5"`);
      expect(p.verdict).toBe("passes-without-fix");
    } finally {
      await early.close();
    }
  });

  it("not-probeable when the model line was deleted", async () => {
    const text = `a = 1\nx = "gpt-4o"\nb = 2`;
    const f = detectOwn({ path: "f.py", text })[0]!;
    const p = await proveFinding(target, f, text, "a = 1\nb = 2");
    expect(p.verdict).toBe("not-probeable");
  });

  it.each([
    [`placeholder = "e.g., gpt-4o"`],
    [`label: "OpenAI ASR (whisper-1)",`],
    [`throw new Error("set MODEL=openai:gpt-4.1 first")`],
  ])("text-only for an id inside prose: %s", async (text) => {
    const f = detectOwn({ path: "ui.ts", text })[0]!;
    const p = await proveFinding(target, f, text, null);
    expect(p.verdict).toBe("text-only");
    expect(p.before).toMatchObject({ skipped: expect.stringMatching(/inside text/) });
  });

  it("not-probeable for rules without a contract probe", async () => {
    const f: Finding = { ruleId: "SF-2027-02-20-PASSWORD-OAUTH", file: "s.js", line: 1, column: 1, match: "login", snippet: "", confidence: "high", engine: "sf-auth-cutover" };
    expect((await proveFinding(target, f, "conn.login(u, p)", null)).verdict).toBe("not-probeable");
  });

  it("flags a 200 the stub marked as a contract breach (lone language hint)", async () => {
    const text = `client.audio.transcriptions.create(model="gpt-transcribe", language="de")`;
    const f = detectOwn({ path: "g.py", text }).find((x) => x.ruleId === "OAI-TRANSCRIBE-LANGUAGES")!;
    const p = await proveFinding(target, f, text, text.replace(`language="de"`, `languages=["de"]`));
    expect(p.before).toMatchObject({ status: 200, ruleHit: true, failed: true });
    expect(p.verdict).toBe("fail-pass");
  });
});

describe("stub: speech and Realtime after Jan 6", () => {
  it("refuses a Realtime model on /v1/audio/speech (the wrong id-only swap)", async () => {
    const res = await fetch(`${stub.openaiBaseUrl}/audio/speech`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-realtime-2.1-mini", voice: "alloy", input: "x" }),
    });
    expect(res.status).toBe(400);
    expect(stub.stub.requests.at(-1)?.ruleId).toBe("OAI-2027-01-06-TTS");
  });

  it.each([
    [{ session: { type: "realtime", model: "gpt-realtime-2.1", audio: { output: { voice: "onyx" } } } }, 400],
    [{ session: { type: "realtime", model: "gpt-realtime-2.1", audio: { output: { voice: "marin" } } } }, 200],
    [{ model: "gpt-realtime-2.1", voice: "nova" }, 400],
  ])("client_secrets %j -> %i", async (body, status) => {
    const res = await fetch(`${stub.openaiBaseUrl}/realtime/client_secrets`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(res.status).toBe(status);
  });

  it("404s a retired Realtime model in the GA session shape", async () => {
    const res = await fetch(`${stub.openaiBaseUrl}/realtime/client_secrets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: { type: "realtime", model: "gpt-realtime" } }),
    });
    expect(res.status).toBe(404);
  });

  it("404s fine-tuned ids whose base model is retired", async () => {
    const res = await fetch(`${stub.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "ft:gpt-4o-2024-08-06:acme::abc123", messages: [] }),
    });
    expect(res.status).toBe(404);
  });
});
