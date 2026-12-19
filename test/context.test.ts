import { describe, expect, it } from "vitest";
import { enclosingCollection, inPythonDocstring, reuseContext } from "../src/detect/context.ts";
import { detectModelIds } from "../src/detect/own.ts";
import { keepEngineSampling, scanFiles } from "../src/detect/scan.ts";
import { lineStarts } from "../src/detect/text.ts";
import type { Finding } from "../src/detect/types.ts";

const file = (path: string, text: string) => ({ path, text });

/** The reuse verdict for the first model-id finding in a one-file snippet. */
function ctx(path: string, text: string) {
  const f = file(path, text);
  const [hit] = detectModelIds(f);
  if (!hit) throw new Error("no finding");
  return reuseContext(f, lineStarts(text), hit)?.kind ?? null;
}

/** Findings after the full per-file pipeline (own + engine + demotion), default threshold. */
function shown(path: string, text: string): Finding[] {
  return scanFiles([file(path, text)]).findings.filter((f) => f.confidence !== "low");
}

describe("reuseContext: membership checks", () => {
  it.each([
    ["a.py", `if name.startswith(("gpt-5", "gpt-4")):\n    pass`],
    ["a.ts", `return this.currentModel.includes('gpt-5')`],
    ["a.go", `if strings.Contains(lowerName, "gpt-4o") {`],
    ["a.ts", `if (state.modelId === 'gpt-4o-mini') {`],
    ["a.ts", `!['whisper-1', 'gpt-4o-transcribe'].includes(modelId)`],
    ["a.py", `if model in ("gpt-4o", "gpt-4.1"):`],
    ["a.rs", `if m.starts_with("claude-opus-4-5") {`],
  ])("%s: %s", (path, text) => {
    expect(ctx(path, text)).toBe("membership");
  });

  it("an item of a *_PREFIXES tuple", () => {
    const text = `_BUDGET_THINKING_PREFIXES = (\n    "claude-haiku-4-5",\n    "claude-opus-4-5",\n)\n`;
    const f = file("p.py", text);
    const ids = detectModelIds(f);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(reuseContext(f, lineStarts(text), id)?.kind).toBe("membership");
  });

  it("an item of a table whose comment says it is matched by prefix", () => {
    const text = `# Longest prefix wins.\n_EFFORT: tuple = (\n    ("claude-opus-5", ALL),\n    ("claude-opus-4-5", ("low", "high")),\n)\n`;
    expect(ctx("e.py", text)).toBe("membership");
  });

  it("a *_PREFIX constant", () => {
    expect(ctx("t.py", `_REALTIME_MODEL_PREFIX = "gpt-realtime"`)).toBe("membership");
  });

  it("a plain default is not membership", () => {
    expect(ctx("a.py", `DEFAULT_MODEL = "gpt-4o"`)).toBeNull();
    expect(ctx("a.ts", `const m = { model: "gpt-4o", temperature: 0 }`)).toBeNull();
    expect(ctx("a.py", `client.chat.completions.create(model="gpt-4o-mini")`)).toBeNull();
  });
});

describe("reuseContext: price and capability tables", () => {
  it.each([
    ["a.py", `PRICES = {\n    "tts-1": 15.0,\n}`],
    ["a.py", `COST = {\n    "gpt-4o-transcribe": (6.0, 10.0),\n}`],
    ["a.rs", `const T: &[(&str, P)] = &[\n    ("gpt-4o", plain(2.5, 10., 1.25)),\n];`],
    ["a.py", `MODELS = {\n    "gpt-4o": make_model_data(\n        supports_json=False,\n        input_price=2.50 / 1e6,\n    ),\n}`],
    ["m.json", `{\n  "gpt-4o": {\n    "supportsJson": true,\n    "inputPrice": 5e-07\n  }\n}`],
  ])("%s table entry", (path, text) => {
    expect(ctx(path, text)).toBe("table");
  });

  it("a platform id with prefix and suffix as a table key (Bedrock)", () => {
    const text = `M = {\n    "anthropic.claude-3-opus-20240229-v1:0": make_model_data(\n        input_price=None,\n    ),\n}`;
    expect(ctx("c.py", text)).toBe("table");
  });

  it("a catalog entry where the id is a value, not a key, stays", () => {
    expect(ctx("c.json", `{ "llm_name": "whisper-1", "max_tokens": 26214400, "model_type": "speech2text" }`)).toBeNull();
  });

  it("a config key whose value is a sentence is not a table", () => {
    expect(ctx("a.py", `HELP = {\n    "gpt-4o": "the default chat model",\n}`)).toBeNull();
  });
});

describe("reuseContext: billing paths and comments", () => {
  it.each(["crates/acme-usage/src/providers/openai.rs", "src/usage/price.rs", "lib/pricing.ts", "billing/costs.py", "src/credit/estimate.rs"])("%s is billing code", (path) => {
    expect(ctx(path, `let m = "gpt-4o";`)).toBe("billing");
  });

  it("does not treat look-alike segments as billing", () => {
    expect(ctx("src/user-sage/model.ts", `const m = "gpt-4o";`)).toBeNull();
    expect(ctx("src/credentials.ts", `const m = "gpt-4o";`)).toBeNull();
  });

  it("sees Python docstrings", () => {
    const text = `def f():\n    """Dated twins (\`gpt-5-2025-08-07\`) fold into one.\n    more\n    """\n    return 1\n`;
    expect(inPythonDocstring(file("a.py", text), lineStarts(text), 2)).toBe(true);
    expect(inPythonDocstring(file("a.py", text), lineStarts(text), 5)).toBe(false);
    expect(inPythonDocstring(file("a.ts", text), lineStarts(text), 2)).toBe(false);
  });

  it("enclosingCollection stops at a closed bracket", () => {
    const text = `A = [1, 2]\nB = "gpt-4o"\n`;
    expect(enclosingCollection(text, lineStarts(text), 2)).toBeNull();
    const t2 = `# matched by prefix\nKNOWN = [\n  "gpt-4o",\n]`;
    expect(enclosingCollection(t2, lineStarts(t2), 3)).toEqual({ name: "KNOWN", comment: "# matched by prefix" });
  });
});

describe("short ids", () => {
  it("ignores o3 in a CSS class and in prose", () => {
    expect(detectModelIds(file("i.html", `<div class="orbit o3"></div>`))).toHaveLength(0);
    expect(detectModelIds(file("a.py", `x = re.compile(r"^o\\d$")  # OpenAI's o3, o4 stay lower case`))).toHaveLength(0);
  });

  it("still finds whole o3 literals, env values and yaml values", () => {
    expect(detectModelIds(file("a.py", `m = "o3"`))).toHaveLength(1);
    expect(detectModelIds(file("a.ts", `const m = "openai/o3"`))).toHaveLength(1);
    expect(detectModelIds(file(".env", `MODEL=o3`))).toHaveLength(1);
    expect(detectModelIds(file("c.yaml", `model: o3`))).toHaveLength(1);
  });
});

describe("pipeline demotion", () => {
  it("hides a price-table id and drops its edit, keeps the default next to it", () => {
    const text = `PRICES = {\n    "gpt-4o": (2.5, 10.0),\n}\nDEFAULT_MODEL = "gpt-4o"\n`;
    const all = scanFiles([file("m.py", text)]).findings.filter((f) => f.engine === "own");
    const table = all.find((f) => f.line === 2)!;
    const def = all.find((f) => f.line === 4)!;
    expect(table.confidence).toBe("low");
    expect(table.edit).toBeUndefined();
    expect(table.note).toMatch(/price\/capability table/);
    expect(def.confidence).toBe("high");
    expect(def.edit?.replacement).toBe("gpt-6-luna");
  });

  it("does not demote request-field rules (sampling) on a membership-looking line", () => {
    const text = `import anthropic\nc = anthropic.Anthropic()\nc.messages.create(\n    model="claude-opus-5-5",\n    temperature=0.2 if mode == "x" else 0,\n)\n`;
    expect(shown("a.py", text).some((f) => f.ruleId === "ANT-SAMPLING-400")).toBe(true);
  });
});

describe("keepEngineSampling", () => {
  const f = (line: number): Finding => ({ ruleId: "ANT-SAMPLING-400", file: "x", line, column: 1, match: "ANT-CLAUDE5-SAMPLING-400", snippet: "", confidence: "medium", engine: "llm-migration-studio" });
  const run = (path: string, text: string, line: number) => keepEngineSampling(file(path, text), lineStarts(text), f(line));

  it("drops tests, files without Claude, schema descriptions and assertion messages", () => {
    expect(run("x_test.go", `// claude\nbody["temperature"] = 1`, 2)).toBe(false);
    expect(run("a.spec.ts", `// claude\n{top_k: 40}`, 2)).toBe(false);
    expect(run("llm.py", `params["temperature"] = t`, 1)).toBe(false);
    expect(run("llm.go", `// claude\n"temperature": "Sampling temperature (0.0-2.0). Optional.",`, 2)).toBe(false);
    expect(run("c.go", `// claude\nt.Errorf("temperature=%v", x)`, 2)).toBe(false);
  });

  it("keeps a real request field in a Claude file", () => {
    expect(run("anthropic.go", `// claude\nreqBody["temperature"] = *cfg.Temperature`, 2)).toBe(true);
    expect(run("a.py", `# anthropic\nkw = dict(temperature=0.2)`, 2)).toBe(true);
  });

  it("leaves other rules alone", () => {
    const g = { ...f(1), ruleId: "OAI-2027-01-14-GPT4O" };
    expect(keepEngineSampling(file("x_test.go", "gpt-4o"), [0], g)).toBe(true);
  });
});
