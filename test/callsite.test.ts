import { describe, expect, it } from "vitest";
import { lineMap, literalAt, mapLine, readCallSite } from "../src/proof/callsite.ts";

const at = (text: string, needle: string) => text.slice(0, text.indexOf(needle)).split("\n").length;

describe("readCallSite", () => {
  it("reads Python kwargs across lines", () => {
    const t = ["r = client.audio.transcriptions.create(", '    model="whisper-1",', "    file=f,", '    response_format="verbose_json",', '    timestamp_granularities=["word", "segment"],', ")"].join("\n");
    const s = readCallSite(t, 2);
    expect(s.values).toMatchObject({ model: "whisper-1", response_format: "verbose_json", timestamp_granularities: ["word", "segment"] });
  });

  it("reads a TS object literal with numbers and booleans", () => {
    const t = `await client.messages.create({\n  model: "claude-opus-4-5",\n  max_tokens: 10,\n  temperature: 0.2,\n  top_k: 5,\n  stream: false,\n});`;
    const s = readCallSite(t, at(t, "temperature"));
    expect(s.values).toMatchObject({ model: "claude-opus-4-5", temperature: 0.2, top_k: 5 });
  });

  it("canonicalises camelCase SDK keys", () => {
    const t = `generateText({ model: m, topP: 0.9, responseFormat: "json" })`;
    expect(readCallSite(t, 1).values).toMatchObject({ top_p: 0.9, response_format: "json" });
  });

  it("resolves identifiers through assignments and parameter defaults", () => {
    const t = ['MODEL = "gpt-4o"', 'def speak(text, voice: str = "onyx"):', "    return client.audio.speech.create(model=MODEL, voice=voice, input=text)"].join("\n");
    expect(readCallSite(t, 3).values).toMatchObject({ model: "gpt-4o", voice: "onyx" });
  });

  it("does not resolve another object's field by its last name", () => {
    const t = ['class Engine:', '    def __init__(self, model: str = "gpt-5.6-sol"):', "        self.model = model", "", "def title(engine):", '    return titler.complete(model=engine.model, temperature=0.2, max_tokens=64)'].join("\n");
    const site = readCallSite(t, 6);
    expect(site.values).toEqual({ temperature: 0.2 });
    expect(site.unresolved).toEqual(["model"]);
    const own = readCallSite('MODEL = "gpt-4o"\nclass A:\n    model = "o3"\n    def go(self):\n        return c.create(model=self.model)', 5);
    expect(own.values.model).toBe("o3");
  });

  it("reports variables it cannot resolve", () => {
    const s = readCallSite(`create({ model: cfg.pick(), temperature: opts.t })`, 1);
    expect(s.unresolved).toEqual(expect.arrayContaining(["temperature"]));
  });

  it("skips None / null / undefined values", () => {
    expect(readCallSite(`create(model="x", language=None)`, 1).values).not.toHaveProperty("language");
  });

  it("lists explicit nulls, which are still sent, but not undefined, which JSON drops", () => {
    expect(readCallSite(`complete(model=m, temperature=None, top_p=None)`, 1).nulls).toEqual(["temperature", "top_p"]);
    expect(readCallSite(`create({ model: "x", temperature: undefined })`, 1).nulls).toEqual([]);
  });

  it("reads a quoted dict key", () => {
    expect(readCallSite(`payload = {"model": "gpt-4.1", "temperature": 1}`, 1).values).toMatchObject({ model: "gpt-4.1", temperature: 1 });
  });

  it("reads a bare top-level assignment as its own line only", () => {
    const t = `MODEL = "whisper-1"\nOTHER = { temperature: 3 }`;
    const s = readCallSite(t, 1);
    expect(s.values).not.toHaveProperty("temperature");
  });

  it("does not mistake a == comparison for an argument", () => {
    expect(readCallSite(`if (x(model == "gpt-4o")) {}`, 1).values).not.toHaveProperty("model");
  });

  it("reads multipart form fields set one by one", () => {
    const t = `const form = new FormData();\nform.set("model", "whisper-1");\nform.append('language', lang);\nform.set('response_format', 'verbose_json');`;
    expect(readCallSite(t, 2).values).toMatchObject({ model: "whisper-1" });
    expect(readCallSite(t, 3).unresolved).toContain("language");
    expect(readCallSite(t, 4).values).toMatchObject({ response_format: "verbose_json" });
  });

  it("ignores keys that only end with a known name", () => {
    expect(readCallSite(`f({ default_model: "gpt-4o", my_temperature: 2 })`, 1).values).toEqual({});
  });
});

describe("lineMap / mapLine", () => {
  const before = ["a", "b", "temperature: 1,", "c", "d"].join("\n");
  const after = ["a", "B", "c", "d"].join("\n");

  it("maps kept and in-place edited lines", () => {
    const m = lineMap(before, after);
    expect(m(1)).toBe(1);
    expect(m(2)).toBe(2); // b -> B paired in its change block
    expect(m(4)).toBe(3);
  });

  it("maps a removed line to the nearest surviving line above", () => {
    const m = lineMap("a\nx\nb\n", "a\nb\n");
    expect(m(2)).toBeNull();
    expect(mapLine("a\nx\nb\n", "a\nb\n", 2)).toEqual({ line: 1, removed: true });
    expect(mapLine("x\nb\n", "b\n", 1)).toEqual({ line: 1, removed: true });
  });

  it("is the identity for an unchanged text", () => {
    const m = lineMap(before, before);
    for (let i = 1; i <= 5; i++) expect(m(i)).toBe(i);
  });
});

describe("literalAt", () => {
  it("returns the quoted literal around a column", () => {
    const t = `models = ["gpt-4o", "whisper-1"]`;
    expect(literalAt(t, 1, t.indexOf("whisper") + 1)).toBe("whisper-1");
    expect(literalAt(t, 1, t.indexOf("gpt-4o") + 1)).toBe("gpt-4o");
  });
  it("reads unquoted YAML / .env values", () => {
    expect(literalAt("model: gpt-4o # main", 1, 8)).toBe("gpt-4o");
    expect(literalAt("MODEL=o3", 1, 7)).toBe("o3");
  });
  it("returns undefined past the end", () => {
    expect(literalAt("x", 5, 1)).toBeUndefined();
  });
});
