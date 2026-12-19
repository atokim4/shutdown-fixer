import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BUDGET, runAgent, SYSTEM_PROMPT } from "../src/agent/loop.ts";
import { DeterministicFixer } from "../src/agent/stub-model.ts";
import { callTool, closeStubs, suggestedDiff, toolSpecs, type ToolContext } from "../src/agent/tools.ts";
import type { ChatModel, ChatRequest, ChatResponse, ToolCall } from "../src/agent/types.ts";
import { scanFiles } from "../src/detect/scan.ts";

let base: string;
let ctx: ToolContext;

const PY = `from openai import OpenAI\nclient = OpenAI()\n\ndef ask(q):\n    return client.chat.completions.create(model="gpt-4o", messages=[{"role": "user", "content": q}])\n`;
const TS = `const msg = await client.messages.create({\n  model: "claude-opus-4-5",\n  temperature: 0.2,\n  max_tokens: 9,\n});\n`;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "sf-agent-"));
  const dir = join(base, "repo");
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(base, "home"));
  await writeFile(join(dir, "src/ask.py"), PY);
  await writeFile(join(dir, "src/sum.ts"), TS);
  const files = [
    { path: "src/ask.py", text: PY },
    { path: "src/sum.ts", text: TS },
  ];
  const findings = scanFiles(files).findings.filter((f) => f.engine === "own");
  ctx = {
    dir,
    original: new Map(files.map((f) => [f.path, f.text])),
    findings,
    testCommands: { env: [process.execPath, "-e", "console.log(JSON.stringify(process.env))"], fail: [process.execPath, "-e", "process.exit(3)"] },
    testTimeoutMs: 10_000,
    asOf: "2027-03-01",
    today: "2026-12-19",
    home: join(base, "home"),
    stubs: {},
    touched: new Set(),
    testRuns: [],
    probes: [],
  };
});
afterEach(async () => {
  await closeStubs(ctx);
  await rm(base, { recursive: true, force: true });
});

const run = (name: string, args: unknown) => callTool(name, typeof args === "string" ? args : JSON.stringify(args), ctx);

describe("tool specs", () => {
  it("exposes the tools as JSON Schema without draft markers or safe-int noise", () => {
    const specs = toolSpecs();
    expect(specs.map((s) => s.function.name)).toEqual(["list_findings", "read_file", "search", "apply_patch", "edit_file", "start_stub_server", "probe", "run_tests", "finish"]);
    const text = JSON.stringify(specs);
    expect(text).not.toContain("$schema");
    expect(text).not.toContain("9007199254740991");
    for (const s of specs) expect(s.function.parameters).toMatchObject({ type: "object", additionalProperties: false });
  });
});

describe("callTool validation", () => {
  it("rejects unknown tools, bad JSON, wrong types and extra keys without throwing", async () => {
    expect(await run("rm_rf", {})).toMatchObject({ ok: false, content: expect.stringMatching(/unknown tool/) });
    expect(await run("read_file", "{nope")).toMatchObject({ ok: false, content: expect.stringMatching(/not valid JSON/) });
    expect(await run("read_file", { path: 3 })).toMatchObject({ ok: false, content: expect.stringMatching(/invalid arguments.*path/) });
    expect(await run("read_file", { path: "src/ask.py", shell: "ls" })).toMatchObject({ ok: false });
    expect(await run("list_findings", "")).toMatchObject({ ok: true });
  });
});

describe("read_file / search", () => {
  it("numbers lines and honours ranges", async () => {
    const r = await run("read_file", { path: "src/ask.py", start_line: 4, end_line: 5 });
    expect(r.content).toMatch(/^src\/ask\.py lines 4-5 of 6\n4\| def ask/);
  });
  it("refuses paths outside the repo, .git and dependency folders", async () => {
    for (const path of ["../secret", "/etc/passwd", ".git/config", "node_modules/x/index.js"]) {
      expect((await run("read_file", { path })).ok).toBe(false);
    }
  });
  it("refuses to read through a symlink that leaves the repo", async () => {
    await writeFile(join(base, "outside.txt"), "secret");
    await symlink(join(base, "outside.txt"), join(ctx.dir, "link.txt"));
    expect(await run("read_file", { path: "link.txt" })).toMatchObject({ ok: false, content: expect.stringMatching(/symlink/) });
  });
  it("reports a missing file and a start past the end", async () => {
    expect((await run("read_file", { path: "nope.py" })).content).toMatch(/no such file/);
    expect((await run("read_file", { path: "src/ask.py", start_line: 99 })).content).toMatch(/has 6 lines/);
  });
  it("searches with a regex and a folder filter", async () => {
    expect((await run("search", { pattern: "model=\"gpt-4o\"" })).content).toMatch(/^src\/ask\.py:5:/);
    expect((await run("search", { pattern: "claude", path_prefix: "src/ask" })).content).toBe("no matches");
    expect((await run("search", { pattern: "(" })).content).toMatch(/bad regex/);
  });
});

describe("list_findings / apply_patch", () => {
  it("lists findings with dated sources and suggested diffs", async () => {
    const r = JSON.parse((await run("list_findings", {})).content);
    expect(r.total).toBe(ctx.findings.length);
    expect(r.findings[0]).toMatchObject({ index: 0, source: expect.stringMatching(/read 2026-12-19/) });
    // every finding comes with what the untouched code gets from the post-shutdown stub
    for (const f of r.findings) expect(f.original_after_shutdown).toMatch(/^(fails|passes|not probeable)/);
    expect(r.findings.some((f: { original_after_shutdown: string }) => f.original_after_shutdown.startsWith("fails"))).toBe(true);
    expect(Object.keys(r.suggested_diffs).sort()).toEqual(["src/ask.py", "src/sum.ts"]);
    expect(r.next_offset).toBeNull();
  });

  it("pages large finding lists and sends each file's diff once", async () => {
    const many = Array.from({ length: 90 }, (_, i) => `m${i} = "gpt-4o"`).join("\n") + "\n";
    await writeFile(join(ctx.dir, "big.py"), many);
    ctx.findings = scanFiles([{ path: "big.py", text: many }]).findings.filter((f) => f.engine === "own");
    ctx.original.set("big.py", many);
    const p1 = JSON.parse((await run("list_findings", {})).content);
    const p2 = JSON.parse((await run("list_findings", { offset: p1.next_offset })).content);
    expect(p1.findings).toHaveLength(40);
    expect(p2.findings[0].index).toBe(40);
    expect(Object.keys(p1.suggested_diffs)).toEqual(["big.py"]);
    expect(p2.suggested_diffs).toEqual({});
  });

  it("applies a diff, tracks the file and refuses a stale one", async () => {
    const d = suggestedDiff("src/ask.py", PY, ctx.findings);
    expect((await run("apply_patch", { diff: d })).ok).toBe(true);
    expect(await readFile(join(ctx.dir, "src/ask.py"), "utf8")).toContain('model="gpt-6-luna"');
    expect([...ctx.touched]).toEqual(["src/ask.py"]);
    const again = await run("apply_patch", { diff: d });
    expect(again).toMatchObject({ ok: false, content: expect.stringMatching(/patch refused/) });
  });

  it("edits by exact text, picks the occurrence near a line and explains misses", async () => {
    const twice = 'a = "gpt-4o"\nb = 1\na = "gpt-4o"\n';
    await writeFile(join(ctx.dir, "two.py"), twice);
    expect((await run("edit_file", { path: "two.py", old: 'a = "gpt-4o"', new: 'a = "gpt-6-luna"' })).content).toMatch(/appears 2 times.*lines 1, 3/);
    const r = await run("edit_file", { path: "two.py", old: 'a = "gpt-4o"', new: 'a = "gpt-6-luna"', near_line: 3 });
    expect(r).toMatchObject({ ok: true, content: expect.stringMatching(/^edited two.py at line 3\n--- a\/two.py/) });
    expect(await readFile(join(ctx.dir, "two.py"), "utf8")).toBe('a = "gpt-4o"\nb = 1\na = "gpt-6-luna"\n');
    expect(ctx.original.get("two.py")).toBe(twice);
    expect([...ctx.touched]).toContain("two.py");
    // read_file's "NN| " prefix pasted into old
    const miss = await run("edit_file", { path: "src/ask.py", old: '5|     return client.chat.completions.create(model="gpt-4)', new: "x" });
    expect(miss).toMatchObject({ ok: false, errorType: "tool_error", content: expect.stringMatching(/old text not found/) });
    const prefixed = await run("edit_file", { path: "src/ask.py", old: "1| from openai import OpenAI", new: "x" });
    expect(prefixed.content).toMatch(/Line 1 has "from openai import OpenAI".*without the "NN\| " prefix/);
    expect((await run("edit_file", { path: "../escape.py", old: "a", new: "b" })).ok).toBe(false);
  });

  it("refuses to re-run an insertion that is already applied (the 4x repeat from a traced 4B run)", async () => {
    const json = '{\n  "rows": [\n    {\n      "match": ["claude-opus-4-5*"],\n      "x": 1\n    }\n  ]\n}\n';
    await writeFile(join(ctx.dir, "controls.json"), json);
    const call = { path: "controls.json", old: '      "match": ["claude-opus-4-5*"],', new: '      "match": ["claude-opus-4-5*"],\n      "replacement": "claude-opus-5-5",', near_line: 4 };
    expect((await run("edit_file", call)).ok).toBe(true);
    const again = await run("edit_file", call);
    expect(again).toMatchObject({ ok: false, content: expect.stringMatching(/already applied in controls.json \(line 4\).*insert the text twice/) });
    expect((await readFile(join(ctx.dir, "controls.json"), "utf8")).match(/replacement/g)).toHaveLength(1);
  });

  it("refuses an edit that leaves a JSON file unparsable", async () => {
    await writeFile(join(ctx.dir, "c2.json"), '{\n  "a": 1,\n  "b": 2\n}\n');
    const r = await run("edit_file", { path: "c2.json", old: '"a": 1,', new: '"a": 1\n  "z": 3,' });
    expect(r).toMatchObject({ ok: false, content: expect.stringMatching(/would no longer be valid JSON/) });
    expect((await run("edit_file", { path: "c2.json", old: '"a": 1,', new: '"a": 1,\n  "z": 3,' })).ok).toBe(true);
  });

  it("refuses edits to a file whose findings all pass on the original code", async () => {
    // the openworker shape: an Opus 4.5 glob in a controls table, which the post-shutdown API never sees as a model id
    const text = '{\n  "rows": [\n    {\n      "match": ["claude-opus-4-5*"],\n      "thinking": "off"\n    }\n  ]\n}\n';
    await writeFile(join(ctx.dir, "controls.json"), text);
    ctx.original.set("controls.json", text);
    const glob = scanFiles([{ path: "controls.json", text }]).findings;
    expect(glob).toHaveLength(1);
    const i = ctx.findings.push(...glob) - 1;
    const listed = JSON.parse((await run("list_findings", {})).content).findings[i];
    expect(listed.original_after_shutdown).toMatch(/^passes/);
    const edit = await run("edit_file", { path: "controls.json", old: '"claude-opus-4-5*"', new: '"claude-opus-5-5*"' });
    expect(edit).toMatchObject({ ok: false, content: expect.stringMatching(new RegExp(`edit refused: every finding in controls.json \\(finding ${i}\\) already passes`)) });
    const patch = await run("apply_patch", { diff: "--- a/controls.json\n+++ b/controls.json\n@@ -4 +4 @@\n-      \"match\": [\"claude-opus-4-5*\"],\n+      \"match\": [\"claude-opus-5-5*\"],\n" });
    expect(patch).toMatchObject({ ok: false, content: expect.stringMatching(/already passes/) });
    expect(await readFile(join(ctx.dir, "controls.json"), "utf8")).toBe(text);
    // a file with a finding that fails stays editable
    expect((await run("edit_file", { path: "src/ask.py", old: 'model="gpt-4o"', new: 'model="gpt-6-luna"' })).ok).toBe(true);
  });

  it("records the original text of a file the agent creates", async () => {
    const d = "--- /dev/null\n+++ b/tests/test_new.py\n@@ -0,0 +1 @@\n+def test_x(): pass\n";
    expect((await run("apply_patch", { diff: d })).ok).toBe(true);
    expect(ctx.original.get("tests/test_new.py")).toBe("");
  });
});

describe("stubs, probe, tests, finish", () => {
  it("probes before and after a patch", async () => {
    const i = ctx.findings.findIndex((f) => f.file === "src/ask.py");
    const before = JSON.parse((await run("probe", { finding: i })).content);
    expect(before.verdict).toBe("unpatched");
    await run("apply_patch", { diff: suggestedDiff("src/ask.py", PY, ctx.findings) });
    const after = JSON.parse((await run("probe", { finding: i })).content);
    expect(after.verdict).toBe("fail-pass");
    expect(ctx.probes).toHaveLength(2);
    expect((await run("probe", { finding: 999 })).content).toMatch(/no finding 999/);
  });

  it("runs only configured commands, with a scrubbed env that points at the stub", async () => {
    process.env.SF_TEST_LEAK = "should-not-leak";
    try {
      await run("start_stub_server", { kind: "llm" });
      const r = await run("run_tests", { name: "env" });
      const env = JSON.parse(r.content.slice(r.content.indexOf("\n") + 1));
      expect(env.SF_TEST_LEAK).toBeUndefined();
      expect(env.OPENAI_BASE_URL).toBe(ctx.stubs.llm!.openaiBaseUrl);
      expect(env.OPENAI_API_KEY).toMatch(/stub/);
      expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:9");
      expect(env.HOME).toBe(ctx.home);
    } finally {
      delete process.env.SF_TEST_LEAK;
    }
    expect((await run("run_tests", { name: "fail" })).content).toMatch(/^exit 3/);
    expect((await run("run_tests", { name: "npm" })).content).toMatch(/unknown test command/);
    expect((await run("run_tests", { name: "env", args: ["; rm -rf /"] })).ok).toBe(false);
    expect(ctx.testRuns).toHaveLength(2);
  });

  it("starts the Salesforce stub and hands out its env", async () => {
    const r = JSON.parse((await run("start_stub_server", { kind: "salesforce" })).content);
    expect(r).toMatchObject({ kind: "salesforce", SF_CLIENT_ID: "stub-client" });
    const pw = await fetch(`${r.SF_INSTANCE_URL}/services/oauth2/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "password", client_id: r.SF_CLIENT_ID, client_secret: r.SF_CLIENT_SECRET, username: r.SF_USERNAME, password: r.SF_PASSWORD }),
    });
    expect(pw.status).toBe(400);
  });

  it("finish validates finding indexes", async () => {
    expect((await run("finish", { summary: "x", unresolved: [{ finding: 42, reason: "?" }] })).ok).toBe(false);
    expect(ctx.finished).toBeUndefined();
    const all = ctx.findings.map((_, i) => ({ finding: i, reason: "not fixed" }));
    expect((await run("finish", { summary: "done", unresolved: all })).ok).toBe(true);
    expect(ctx.finished).toEqual({ summary: "done", unresolved: all });
  });

  it("finish refuses an all-clear when findings were neither proven nor listed", async () => {
    const r = await run("finish", { summary: "No unresolved findings.", unresolved: [] });
    expect(r).toMatchObject({ ok: false, errorType: "tool_error", content: expect.stringMatching(/finish refused: \d+ findings/) });
    // the refusal hands over a ready unresolved list that finish then accepts
    const ready = JSON.parse(r.content.trim().split("\n").at(-1)!);
    expect(ready.map((u: { finding: number }) => u.finding)).toEqual(ctx.findings.map((_, i) => i));
    expect(ctx.finished).toBeUndefined();
    // a finding whose original request fails gets the fix path, not a ready-made excuse
    const fails = ctx.findings.findIndex((f) => f.file === "src/sum.ts");
    expect(JSON.parse((await run("probe", { finding: fails })).content).verdict).toBe("unpatched");
    const r2 = await run("finish", { summary: "x", unresolved: [] });
    expect(r2.content).toMatch(new RegExp(`finding ${fails}: the original request fails.*read_file \\{"path": "src/sum.ts".*edit_file`));
    expect(r2.content).not.toMatch(new RegExp(`"finding":${fails},`));
    // proving one finding and listing the rest is enough
    const i = ctx.findings.findIndex((f) => f.file === "src/ask.py");
    await run("apply_patch", { diff: suggestedDiff("src/ask.py", PY, ctx.findings) });
    expect(JSON.parse((await run("probe", { finding: i })).content).verdict).toBe("fail-pass");
    const rest = ctx.findings.map((_, j) => j).filter((j) => j !== i).map((j) => ({ finding: j, reason: "left for a human" }));
    expect((await run("finish", { summary: "one fixed", unresolved: rest })).ok).toBe(true);
  });
});

/** A model that replays a fixed list of responses. */
class Script implements ChatModel {
  name = "script";
  seen: ChatRequest[] = [];
  constructor(private readonly steps: ((req: ChatRequest) => ChatResponse)[]) {}
  async complete(req: ChatRequest): Promise<ChatResponse> {
    this.seen.push({ messages: [...req.messages], tools: req.tools });
    const s = this.steps.shift();
    if (!s) throw new Error("script ran out");
    return s(req);
  }
}
const calls = (...cs: [string, unknown][]): ChatResponse => ({
  message: {
    role: "assistant",
    content: null,
    tool_calls: cs.map(([n, a], i): ToolCall => ({ id: `t${i}`, type: "function", function: { name: n, arguments: JSON.stringify(a) } })),
  },
  usage: { prompt_tokens: 100, completion_tokens: 10 },
});
const text = (content: string): ChatResponse => ({ message: { role: "assistant", content } });
/** Every finding listed as unresolved: the only honest finish when nothing was proven. */
const allOpen = () => ctx.findings.map((_, i) => ({ finding: i, reason: "not fixed" }));

describe("runAgent", () => {
  it("sends the system prompt and tools, and stops on finish", async () => {
    const m = new Script([() => calls(["list_findings", {}]), () => calls(["finish", { summary: "ok", unresolved: allOpen() }])]);
    const r = await runAgent(m, ctx);
    expect(r.stop).toBe("finished");
    expect(r.steps).toBe(2);
    expect(r.usage).toEqual({ prompt_tokens: 200, completion_tokens: 20 });
    expect(m.seen[0]!.messages[0]).toEqual({ role: "system", content: SYSTEM_PROMPT });
    expect(m.seen[0]!.tools).toHaveLength(9);
    // the tool result is answered with the same call id
    expect(m.seen[1]!.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "t0" });
  });

  it("nudges once when the model only talks, then stops", async () => {
    const m = new Script([() => text("I think it's fine"), () => text("really")]);
    const r = await runAgent(m, ctx);
    expect(r.stop).toBe("no-tool-call");
    expect(m.seen[1]!.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringMatching(/Use the tools/) });
  });

  it("feeds tool errors back instead of crashing", async () => {
    const m = new Script([() => calls(["read_file", { path: "../../etc/passwd" }]), () => calls(["finish", { summary: "x", unresolved: allOpen() }])]);
    const r = await runAgent(m, ctx);
    expect(r.trace[0]).toMatchObject({ tool: "read_file", ok: false });
    expect(r.brokenToolCalls).toBe(1);
    expect(r.stop).toBe("finished");
  });

  it("says so when a refused call is sent again unchanged", async () => {
    const bad = ["read_file", { path: "../../etc/passwd" }] as [string, unknown];
    const m = new Script([() => calls(bad), () => calls(bad), () => calls(["finish", { summary: "x", unresolved: allOpen() }])]);
    const r = await runAgent(m, ctx);
    expect(r.brokenToolCalls).toBe(2);
    expect(r.repeatedToolCalls).toBe(1);
    expect(m.seen[1]!.messages.at(-1)!.content).not.toMatch(/already sent this exact call/);
    expect(m.seen[2]!.messages.at(-1)!.content).toMatch(/already sent this exact call and it was refused/);
  });

  it("enforces the step budget", async () => {
    const m = new Script(Array.from({ length: 10 }, () => () => calls(["list_findings", {}])));
    expect((await runAgent(m, ctx, { ...DEFAULT_BUDGET, maxSteps: 3 })).stop).toBe("max-steps");
    expect(m.seen).toHaveLength(3);
  });

  it("answers every call id once the tool budget is used up", async () => {
    const m = new Script([() => calls(["list_findings", {}], ["list_findings", {}], ["list_findings", {}])]);
    const r = await runAgent(m, ctx, { ...DEFAULT_BUDGET, maxToolCalls: 2 });
    expect(r.stop).toBe("max-tool-calls");
    const toolMsgs = r.messages.filter((x) => x.role === "tool");
    expect(toolMsgs).toHaveLength(3);
    expect(toolMsgs[2]).toMatchObject({ content: expect.stringMatching(/budget/) });
  });

  it("enforces the token budget", async () => {
    const m = new Script(Array.from({ length: 5 }, () => () => calls(["list_findings", {}])));
    expect((await runAgent(m, ctx, { ...DEFAULT_BUDGET, maxTokens: 150 })).stop).toBe("max-tokens");
    expect(m.seen).toHaveLength(2);
  });
});

describe("DeterministicFixer", () => {
  it("lists, patches, probes, runs tests and finishes with honest open items", async () => {
    ctx.testCommands = { ok: [process.execPath, "-e", "0"] };
    const r = await runAgent(new DeterministicFixer(), ctx);
    expect(r.stop).toBe("finished");
    expect(r.trace.map((t) => t.tool)).toEqual(["list_findings", "apply_patch", "apply_patch", ...ctx.findings.map(() => "probe"), "run_tests", "finish"]);
    expect(ctx.finished!.unresolved).toEqual([]);
    expect(ctx.finished!.summary).toMatch(/3 of 3 findings proven/);
    expect(await readFile(join(ctx.dir, "src/sum.ts"), "utf8")).not.toContain("temperature");
  });

  it("is deterministic: two runs give the same trace", async () => {
    const a = await runAgent(new DeterministicFixer(), ctx);
    const t1 = a.trace.map((t) => `${t.tool}${t.args}`);
    // fresh copy of the starting state
    await writeFile(join(ctx.dir, "src/ask.py"), PY);
    await writeFile(join(ctx.dir, "src/sum.ts"), TS);
    ctx.finished = undefined;
    const b = await runAgent(new DeterministicFixer(), ctx);
    expect(b.trace.map((t) => `${t.tool}${t.args}`)).toEqual(t1);
  });

  it("explains open items with the finding's own note", async () => {
    const bedrock = `m = "anthropic.claude-opus-4-5-20251101-v1:0"\n`;
    await writeFile(join(ctx.dir, "b.py"), bedrock);
    ctx.findings = scanFiles([{ path: "b.py", text: bedrock }]).findings.filter((f) => f.engine === "own");
    ctx.original = new Map([["b.py", bedrock]]);
    await runAgent(new DeterministicFixer(), ctx);
    expect(ctx.finished!.unresolved).toEqual([{ finding: 0, reason: expect.stringMatching(/404 not_found_error.*platform-specific/) }]);
  });
});
