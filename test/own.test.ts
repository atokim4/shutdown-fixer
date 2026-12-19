import { describe, expect, it } from "vitest";
import { detectClaudeSampling, detectLegacyVoices, detectModelIds, detectTranscribeParams, detectTranslations } from "../src/detect/own.ts";
import type { Finding } from "../src/detect/types.ts";

const file = (path: string, text: string) => ({ path, text });
const apply = (text: string, f: Finding) => text.slice(0, f.edit!.start) + f.edit!.replacement + text.slice(f.edit!.end);

describe("detectModelIds", () => {
  it("prefers the dated id over its alias on the same offset", () => {
    const [f, ...rest] = detectModelIds(file("a.ts", `const m = "claude-opus-4-5-20251101";`));
    expect(rest).toHaveLength(0);
    expect(f!.match).toBe("claude-opus-4-5-20251101");
    expect(f!.ruleId).toBe("ANT-2027-01-22-OPUS45");
  });

  it.each([
    ["a.py", `m = "gpt-4o"`, `m = "gpt-6-luna"`],
    ["a.go", `const M = "whisper-1"`, `const M = "gpt-transcribe"`],
    ["c.yaml", `model: gpt-4.1-mini`, `model: gpt-6-luna`],
    [".env", `MODEL=o3`, `MODEL=gpt-6.2-sol`],
    ["r.ts", `"openai/gpt-4o-mini"`, `"openai/gpt-6-luna"`],
  ])("rewrites the id in %s", (path, before, after) => {
    const [f] = detectModelIds(file(path, before));
    expect(f?.edit).toBeDefined();
    expect(apply(before, f!)).toBe(after);
  });

  it.each([
    ["a.rs", `&["tts-1-hd"]`],
    [".env", `MODEL=o3-pro`],
  ])("flags %s but never swaps an id whose replacement is on another API", (path, text) => {
    const [f] = detectModelIds(file(path, text));
    expect(f).toBeDefined();
    expect(f!.edit).toBeUndefined();
    expect(f!.note).toMatch(/different API/);
  });

  it("flags but does not rewrite Bedrock, Vertex and fine-tuned ids", () => {
    const text = [`a = "anthropic.claude-opus-4-5-20251101-v1:0"`, `b = "claude-opus-4-5@20251101"`, `c = "ft:gpt-4o-mini-2024-07-18:org::x1"`].join("\n");
    const found = detectModelIds(file("p.py", text));
    expect(found.map((f) => f.line)).toEqual([1, 2, 3]);
    expect(found.every((f) => f.edit === undefined)).toBe(true);
    expect(found[2]!.note).toMatch(/fine-tuned/);
  });

  it("skips comment lines in code but keeps docs, at low confidence", () => {
    expect(detectModelIds(file("a.ts", `// was "gpt-4o"`))).toHaveLength(0);
    const [doc] = detectModelIds(file("README.md", `Set \`model: "gpt-4o"\``));
    expect(doc?.confidence).toBe("low");
    expect(doc?.edit).toBeUndefined();
  });

  it("lowers confidence for tests and for deny-lists that already know about the retirement", () => {
    const [t] = detectModelIds(file("tests/test_x.py", `assert m == "gpt-4o"`));
    expect(t?.confidence).toBe("low");
    expect(t?.edit).toBeUndefined();
    const [aware] = detectModelIds(file("x.py", `RETIRED = ["gpt-4o"]  # deprecated`));
    expect(aware?.confidence).toBe("low");
    expect(aware?.edit).toBeUndefined();
  });

  it("does not flag replacements or look-alikes", () => {
    const text = `["gpt-6-luna", "claude-opus-5-5", "gpt-transcribe", "gpt-4o-mini-tts-x", "claude-haiku-4-5", "gpt-5.1"]`;
    expect(detectModelIds(file("x.ts", text))).toEqual([]);
  });

  it("reports 1-based line and column of the id", () => {
    const [f] = detectModelIds(file("x.py", `\n\n  m = "gpt-4o"`));
    expect([f!.line, f!.column]).toEqual([3, 8]);
    expect(f!.snippet).toBe(`m = "gpt-4o"`);
  });
});

describe("detectClaudeSampling", () => {
  const ts = `const r = await client.messages.create({\n  model: "claude-opus-5-5",\n  temperature: 0.2,\n  top_p: 0.9,\n  max_tokens: 10,\n});\nconst other = { temperature: 1 };\n`;

  it("flags sampling keys inside the Claude call only", () => {
    const found = detectClaudeSampling(file("a.ts", ts));
    expect(found.map((f) => [f.match, f.line])).toEqual([
      ["temperature", 3],
      ["top_p", 4],
    ]);
  });

  it("drops a whole argument line cleanly", () => {
    const [f] = detectClaudeSampling(file("a.ts", ts));
    expect(apply(ts, f!)).not.toContain("temperature: 0.2");
    expect(apply(ts, f!)).toContain("top_p: 0.9");
  });

  it("handles Python kwargs and leaves inline arguments to a human", () => {
    const py = `import anthropic\nresp = client.messages.create(model=MODEL, max_tokens=5, temperature=0.2, messages=msgs)\n`;
    const [f] = detectClaudeSampling(file("a.py", py));
    expect(f?.match).toBe("temperature");
    expect(f?.edit).toBeUndefined();
    expect(f?.note).toMatch(/drop this argument/);
  });

  it("covers LangChain and Vertex constructors", () => {
    const py = `llm = ChatAnthropic(\n    model="claude-sonnet-5",\n    temperature=0,\n)\nv = AnthropicVertex(region="us")\n`;
    expect(detectClaudeSampling(file("chain.py", py)).map((f) => f.line)).toEqual([3]);
  });

  it("ignores files that never talk to Claude and comparisons", () => {
    expect(detectClaudeSampling(file("a.ts", `openai.chat.completions.create({ temperature: 0.2 })`))).toEqual([]);
    expect(detectClaudeSampling(file("a.py", `# claude\nclient.messages.create(x=1 if temperature == 2 else 0)`))).toEqual([]);
  });
});

describe("detectLegacyVoices", () => {
  it("maps legacy voices with speech-bridge's table on the Realtime path", () => {
    const text = `const session = { type: "session.update", voice: "nova" };`;
    const [f] = detectLegacyVoices(file("rt.ts", text));
    expect(f?.confidence).toBe("high");
    expect(apply(text, f!)).toContain(`voice: "coral"`);
    expect(f?.alsoFoundBy).toContain("speech-bridge");
  });

  it.each([
    ["fable", "verse"],
    ["onyx", "cedar"],
  ])("%s -> %s", (voice, mapped) => {
    const text = `tts(voice="${voice}")`;
    const [f] = detectLegacyVoices(file("t.py", text));
    expect(f?.edit?.replacement).toBe(mapped);
    expect(f?.confidence).toBe("medium");
  });

  it("needs a speech context and ignores the same words elsewhere", () => {
    expect(detectLegacyVoices(file("stars.ts", `const star = "nova";`))).toEqual([]);
    expect(detectLegacyVoices(file("t.ts", `// voice "onyx"\nconst x = 1;`))).toEqual([]);
  });

  it("reports docs without an edit", () => {
    const [f] = detectLegacyVoices(file("docs/p.mdx", `Persona(voice="onyx") for text-to-speech`));
    expect(f?.confidence).toBe("low");
    expect(f?.edit).toBeUndefined();
  });
});

describe("detectTranscribeParams", () => {
  it("flags verbose_json, timestamp granularities and the singular language", () => {
    const py = `client.audio.transcriptions.create(model="gpt-transcribe", file=f, language="en", response_format="verbose_json", timestamp_granularities=["word"])`;
    expect(detectTranscribeParams(file("s.py", py)).map((f) => [f.ruleId, f.match])).toEqual([
      ["OAI-TRANSCRIBE-RESPONSE-FORMAT", "verbose_json"],
      ["OAI-TRANSCRIBE-RESPONSE-FORMAT", "timestamp_granularities"],
      ["OAI-TRANSCRIBE-LANGUAGES", "language"],
    ]);
  });

  it("finds multipart fields in Go and Rust builders", () => {
    const go = `req, _ := http.NewRequest("POST", base+"/audio/transcriptions", body)\nw.WriteField("language", cfg.Language)\n`;
    expect(detectTranscribeParams(file("a.go", go)).map((f) => f.ruleId)).toEqual(["OAI-TRANSCRIBE-LANGUAGES"]);
    const rs = `let form = Form::new().text("model", "whisper-1")\n    .text("language", lang.clone());\n`;
    expect(detectTranscribeParams(file("a.rs", rs)).map((f) => f.line)).toEqual([2]);
  });

  it("leaves `languages` and non-transcription code alone", () => {
    expect(detectTranscribeParams(file("a.py", `transcriptions.create(languages=["en"])`))).toEqual([]);
    expect(detectTranscribeParams(file("ui.ts", `const language = "en"; render(language);`))).toEqual([]);
  });

  it("ignores `language` in UI code that only mentions transcription", () => {
    expect(detectTranscribeParams(file("settings.tsx", `<Label>Transcription</Label>\nconst opts = { language: "en" };`))).toEqual([]);
  });

  it("only counts `language` near the transcription request", () => {
    const text = `post("/audio/transcriptions")\n${"\n".repeat(700)}const settings = { language: "en" };`;
    expect(detectTranscribeParams(file("a.ts", text))).toEqual([]);
  });
});

describe("detectTranslations", () => {
  it("flags the endpoint that goes away on Feb 26", () => {
    const found = detectTranslations(file("a.py", `r = client.audio.translations.create(model="whisper-1", file=f)\nurl = "/v1/audio/translations"`));
    expect(found.map((f) => f.line)).toEqual([1, 2]);
    expect(found[0]!.ruleId).toBe("OAI-2027-02-26-TRANSLATIONS");
  });
});

describe("detectOwn", () => {
  it("reports test files at low confidence and never patches them", async () => {
    const { detectOwn } = await import("../src/detect/own.ts");
    const found = detectOwn(file("src/__tests__/tts.test.ts", `realtime.connect({ model: "gpt-4o-realtime", voice: "nova", temperature: 0.2 })`));
    expect(found.length).toBeGreaterThanOrEqual(2);
    expect(found.every((f) => f.confidence === "low" && f.edit === undefined)).toBe(true);
  });
});
