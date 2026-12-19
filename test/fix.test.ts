import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, lstat, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ModelError } from "../src/agent/client.ts";
import type { ChatModel, ChatResponse } from "../src/agent/types.ts";
import { main } from "../src/cli.ts";
import type { Disagreement } from "../src/detect/types.ts";
import { fixRepo, type FixResult } from "../src/fix.ts";
import { makeSandbox, proveWithTests, runCommand, writeChanges } from "../src/proof/sandbox.ts";
import { collapseDisagreements, duplicateLiterals, prBody, reviewMd } from "../src/report/render.ts";

const FIXTURES = join(import.meta.dirname, "fixtures/repos");
let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "sf-fix-"));
});
afterAll(() => rm(tmp, { recursive: true, force: true }));

describe("sandbox", () => {
  it("copies the tree without .git and links node_modules", async () => {
    const repo = join(tmp, "sb");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, "node_modules/pkg"), { recursive: true });
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, ".git/HEAD"), "ref");
    await writeFile(join(repo, "src/a.js"), "1");
    const box = await makeSandbox(repo);
    try {
      expect((await readdir(box.dir)).sort()).toEqual(["node_modules", "src"]);
      expect((await lstat(join(box.dir, "node_modules"))).isSymbolicLink()).toBe(true);
      await writeChanges(box.dir, [{ path: "src/a.js", after: "2" }, { path: "src/new/b.js", after: "3" }]);
      expect(await readFile(join(repo, "src/a.js"), "utf8")).toBe("1");
      expect(await readFile(join(box.dir, "src/new/b.js"), "utf8")).toBe("3");
      await writeChanges(box.dir, [{ path: "src/a.js", after: null }]);
      await expect(readFile(join(box.dir, "src/a.js"))).rejects.toThrow();
      await expect(writeChanges(box.dir, [{ path: "node_modules/pkg/x.js", after: "evil" }])).rejects.toThrow(/dependency/);
    } finally {
      await box.dispose();
    }
    await expect(readdir(box.dir)).rejects.toThrow();
  });

  it("kills a command that runs past its timeout, children included", async () => {
    const r = await runCommand(tmp, [process.execPath, "-e", "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'inherit'}); setTimeout(()=>{},60000)"], {
      home: tmp,
      timeoutMs: 300,
    });
    expect(r.timedOut).toBe(true);
    expect(r.durationMs).toBeLessThan(5000);
  });

  it("caps output and rejects a command that cannot start", async () => {
    const r = await runCommand(tmp, [process.execPath, "-e", "process.stdout.write('x'.repeat(300000))"], { home: tmp });
    expect(r.output.length).toBeLessThanOrEqual(64 * 1024);
    await expect(runCommand(tmp, ["/nonexistent/bin"], { home: tmp })).rejects.toThrow();
    await expect(runCommand(tmp, [], { home: tmp })).rejects.toThrow(/empty/);
  });

  it.each([
    ["fail-pass", "process.exit(require('fs').readFileSync('flag','utf8')==='fixed'?0:1)", "fixed"],
    ["pass-pass", "process.exit(0)", "fixed"],
    ["fail-fail", "process.exit(1)", "fixed"],
    ["pass-fail", "process.exit(require('fs').readFileSync('flag','utf8')==='fixed'?1:0)", "fixed"],
  ])("proveWithTests reports %s", async (verdict, script, flag) => {
    const repo = join(tmp, `p-${verdict}`);
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, "flag"), "broken");
    const p = await proveWithTests(repo, [{ path: "flag", after: flag }], [], [process.execPath, "-e", script], { timeoutMs: 10_000 });
    expect(p.verdict).toBe(verdict);
  });

  it("puts new test files in both copies", async () => {
    const repo = join(tmp, "p-tests");
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, "code"), "old");
    const p = await proveWithTests(
      repo,
      [{ path: "code", after: "new" }],
      [{ path: "check.js", after: "process.exit(require('fs').readFileSync('code','utf8')==='new'?0:1)" }],
      [process.execPath, "check.js"],
    );
    expect(p.verdict).toBe("fail-pass");
  });
});

describe("fixRepo on the polyglot fixture", () => {
  let r: FixResult;
  let out: string;
  const snapshot = new Map<string, string>();
  beforeAll(async () => {
    for (const f of ["app/stt.py", "src/summarize.ts", "config.yaml"]) snapshot.set(f, await readFile(join(FIXTURES, "polyglot", f), "utf8"));
    out = join(tmp, "out-poly");
    r = await fixRepo(join(FIXTURES, "polyglot"), { today: "2026-12-19", outDir: out });
  });

  it("never writes to the repo it fixes", async () => {
    for (const [f, text] of snapshot) expect(await readFile(join(FIXTURES, "polyglot", f), "utf8")).toBe(text);
  });

  it("proves every applied edit and leaves the rest open", () => {
    const count = (v: string) => r.proofs.filter((p) => p.verdict === v).length;
    expect(count("fail-pass")).toBe(12);
    expect(count("still-failing")).toBe(0);
    expect(r.agent.stop).toBe("finished");
    expect(r.agent.unresolved).toHaveLength(r.proofs.length - 12);
  });

  it("never swaps tts-1 to a Realtime id on the speech endpoint", () => {
    expect(r.diff).not.toMatch(/\+.*speech\.create\(model="gpt-realtime/);
    const tts = r.scan.findings.findIndex((f) => f.match === "tts-1");
    expect(r.proofs[tts]!.verdict).toBe("unpatched");
  });

  it("writes the four outputs", async () => {
    expect((await readdir(out)).sort()).toEqual(["PATCH.diff", "PR_BODY.md", "REVIEW.md", "proof.json"]);
    const proof = JSON.parse(await readFile(join(out, "proof.json"), "utf8"));
    expect(proof.proofs).toHaveLength(r.scan.findings.length);
    expect(await readFile(join(out, "PATCH.diff"), "utf8")).toBe(r.diff);
  });

  it("PR body: table, open list, caveats, dated sources", () => {
    const body = prBody(r);
    expect(body).toMatch(/^18 call sites in this repo use models or endpoints that shut down between 2026-11-30 and 2027-02-26\./);
    expect(body).toContain("| `src/summarize.ts:9` | 2027-01-22 | drop `temperature` | 400 invalid_request_error before, 200 OK after |");
    expect(body).toMatch(/Left for a person to decide:[\s\S]*tts-1/);
    expect(body).toContain("| `sf/login.js:7` | 2027-02-20 | rewrite to client_credentials (12 lines, see PATCH.diff) | 400 invalid_grant before, 200 OK after |");
    expect(body).toMatch(/now lists `gpt-transcribe` more than once/);
    expect(body).toMatch(/model-deprecations \(read 2026-12-19\)/);
    expect(body).not.toMatch(/\[[A-Z][a-z]+ ?[A-Z]?[a-z]*\]/); // no placeholders
  });

  it("REVIEW.md: per-finding request, both answers, source quote", () => {
    const md = reviewMd(r);
    expect(md).toMatch(/\| fail-pass \| 12 \|/);
    expect(md).toContain("Before: `POST /v1/messages` -> **400 invalid_request_error**");
    expect(md).toMatch(/> 2027-02-26: whisper-1/);
    expect(md).toContain("## Agent trace");
  });
});

describe("fixRepo with the repo's own tests", () => {
  it("node-app: the repo test fails without the fix and passes with it", async () => {
    const r = await fixRepo(join(FIXTURES, "node-app"), { today: "2026-12-19", testCommands: { unit: [process.execPath, "--test"] } });
    expect(r.proofs.map((p) => p.verdict)).toEqual(["fail-pass", "fail-pass"]);
    expect(r.testProof?.verdict).toBe("fail-pass");
    expect(r.testProof?.before.output).toMatch(/404/);
    expect(prBody(r)).toMatch(/Repo tests \(`.*--test`\): exit 1 without the fix, exit 0 with it \(fail-pass\)/);
  });

  it("a clean repo gives an empty patch and a one-line body", async () => {
    const repo = join(tmp, "clean");
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, "a.py"), 'MODEL = "gpt-6-luna"\n');
    const r = await fixRepo(repo, { today: "2026-12-19" });
    expect(r.diff).toBe("");
    expect(r.agent.steps).toBe(0);
    expect(prBody(r)).toMatch(/^No calls/);
  });

  it("rejects an unknown proof command", async () => {
    const repo = join(tmp, "proofcmd");
    await cp(join(FIXTURES, "node-app"), repo, { recursive: true });
    await expect(fixRepo(repo, { testCommands: { unit: ["true"] }, proofCommand: "e2e" })).rejects.toThrow(/not configured/);
  });
});

describe("report helpers", () => {
  it("collapses repeated engine disagreements", () => {
    const d = (file: string): Disagreement => ({ engine: "llm-migration-studio", engineRule: "R1", file, line: 1, claim: "c", reason: "not in registry" });
    const c = collapseDisagreements([d("a"), d("b"), d("c"), { ...d("z"), engineRule: "R2" }]);
    expect(c).toEqual([
      { engine: "llm-migration-studio", engineRule: "R1", reason: "not in registry", count: 3, example: "a:1" },
      { engine: "llm-migration-studio", engineRule: "R2", reason: "not in registry", count: 1, example: "z:1" },
    ]);
  });
  it("spots duplicate literals only on changed lines", () => {
    const changes = [{ path: "m.rs", before: `["a", "a"]\n["x", "y"]\n`, after: `["a", "a"]\n["zz", "zz"]\n`, isTest: false }];
    expect(duplicateLiterals(changes)).toEqual(["`m.rs:2` now lists `zz` more than once; dedupe it by hand if it is a choice list."]);
  });
});

describe("CLI fix", () => {
  it("returns 0 when everything is proven and 1 when items stay open", async () => {
    const log = console.log;
    console.log = () => {};
    try {
      expect(await main(["fix", join(FIXTURES, "node-app"), "--out", join(tmp, "cli1"), "--today", "2026-12-19"])).toBe(0);
      expect(await main(["fix", join(FIXTURES, "polyglot"), "--out", join(tmp, "cli2"), "--text-only"])).toBe(1);
    } finally {
      console.log = log;
    }
  });
  it("returns 2 on bad usage", async () => {
    const err = console.error;
    console.error = () => {};
    try {
      expect(await main(["fix", join(FIXTURES, "node-app")])).toBe(2);
      expect(await main(["fix", "x", "--out", "y", "--model", "gpt"])).toBe(2);
      expect(await main(["fix", "x", "--out", "y", "--test", "nocommand"])).toBe(2);
      expect(await main(["fix", "x", "--out", "y", "--max-steps", "-1"])).toBe(2);
    } finally {
      console.error = err;
    }
  });
});

describe("fixRepo when the model dies mid-run", () => {
  /** Edits one line, then times out, as the traced Qwen3-4B run did on its 11th request. */
  class EditsThenTimesOut implements ChatModel {
    readonly name = "edits-then-times-out";
    private n = 0;
    async complete(): Promise<ChatResponse> {
      const n = this.n++;
      const call = (name: string, args: object): ChatResponse => ({
        message: { role: "assistant", content: null, tool_calls: [{ id: `c${n}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      });
      if (n === 0) return call("list_findings", {});
      if (n === 1) return call("edit_file", { path: "src/summarize.mjs", old: "      temperature: 0.3,\n", new: "" });
      throw new ModelError("timed out after 120 s", undefined, "timeout");
    }
  }

  it("keeps the edits made so far, re-proves them and writes the outputs", async () => {
    const out = join(tmp, "out-timeout");
    const r = await fixRepo(join(FIXTURES, "node-app"), { model: new EditsThenTimesOut(), today: "2026-12-19", outDir: out });
    expect(r.agent.stop).toBe("model-error");
    expect(r.agent.modelError).toMatch(/^ModelError\.timeout: timed out/);
    expect(r.diff).toMatch(/^-\s+temperature: 0\.3,$/m);
    const sampling = r.scan.findings.findIndex((f) => f.ruleId === "ANT-SAMPLING-400");
    expect(r.proofs[sampling]!.verdict).toBe("fail-pass");
    expect(JSON.parse(await readFile(join(out, "proof.json"), "utf8"))).toMatchObject({ stop: "model-error", modelError: expect.stringMatching(/timeout/) });
  });
});

describe("fixRepo with an edit the re-proof rejects", () => {
  /** Sets temperature to null and finishes, like the traced Qwen3-4B run that wrote `temperature=None`. */
  class NullsTemperature implements ChatModel {
    readonly name = "nulls-temperature";
    private n = 0;
    async complete(): Promise<ChatResponse> {
      const n = this.n++;
      const call = (name: string, args: object): ChatResponse => ({
        message: { role: "assistant", content: null, tool_calls: [{ id: `c${n}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      });
      if (n === 0) return call("list_findings", {});
      if (n === 1) return call("edit_file", { path: "src/summarize.mjs", old: "temperature: 0.3,", new: "temperature: null," });
      throw new ModelError("timed out after 120 s", undefined, "timeout");
    }
  }

  it("keeps a file with no proven finding out of PATCH.diff and says so in REVIEW.md", async () => {
    const out = join(tmp, "out-withheld");
    const r = await fixRepo(join(FIXTURES, "node-app"), { model: new NullsTemperature(), today: "2026-12-19", outDir: out });
    const sampling = r.scan.findings.findIndex((f) => f.ruleId === "ANT-SAMPLING-400");
    expect(r.proofs[sampling]!.verdict).toBe("still-failing");
    expect(r.diff).toBe("");
    expect(r.changes).toEqual([]);
    expect(r.withheld.map((w) => w.path)).toEqual(["src/summarize.mjs"]);
    expect(r.withheld[0]!.diff).toMatch(/^\+\s+temperature: null,$/m);
    expect(await readFile(join(out, "PATCH.diff"), "utf8")).toBe("");
    const review = await readFile(join(out, "REVIEW.md"), "utf8");
    expect(review).toMatch(/## Edits left out of PATCH\.diff/);
    expect(review).toMatch(/`src\/summarize\.mjs` \(verdicts: .*still-failing/);
    expect(JSON.parse(await readFile(join(out, "proof.json"), "utf8")).withheld).toEqual([{ path: "src/summarize.mjs", verdicts: expect.arrayContaining(["still-failing"]) }]);
  });
});
