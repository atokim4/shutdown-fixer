import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PatchError, applyEdits, applyFilePatch, createUnifiedDiff, diffLines, parseUnifiedDiff } from "../src/patch/diff.ts";
import { applyPatch, diffOf, planPatch, safePath } from "../src/patch/workspace.ts";

const roundTrip = (before: string, after: string) => {
  const diff = createUnifiedDiff("f.txt", before, after);
  if (before === after) return expect(diff).toBe("");
  const [fp] = parseUnifiedDiff(diff);
  expect(applyFilePatch(before, fp!).text).toBe(after);
};

// tiny deterministic PRNG so failures reproduce
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

describe("diffLines", () => {
  it("finds the shortest script", () => {
    const e = diffLines(["a", "b", "c"], ["a", "x", "c"]);
    expect(e.filter((x) => x.op !== " ").length).toBe(2);
  });
  it("handles empty sides", () => {
    expect(diffLines([], [])).toEqual([]);
    expect(diffLines([], ["a"]).map((e) => e.op)).toEqual(["+"]);
    expect(diffLines(["a"], []).map((e) => e.op)).toEqual(["-"]);
  });
  it("keeps common lines in order", () => {
    const a = "a b c a b b a".split(" ");
    const b = "c b a b a c".split(" ");
    const e = diffLines(a, b);
    expect(e.filter((x) => x.op !== "+").map((x) => a[x.a])).toEqual(a);
    expect(e.filter((x) => x.op !== "-").map((x) => b[x.b])).toEqual(b);
    expect(e.filter((x) => x.op === " ").length).toBe(4); // LCS length of the classic Myers example
  });
});

describe("createUnifiedDiff + apply round trip", () => {
  it.each([
    ["one-line swap", 'model = "gpt-4o"\n', 'model = "gpt-6-luna"\n'],
    ["drop a line", "a\ntemperature: 0.2,\nb\n", "a\nb\n"],
    ["add at end", "a\n", "a\nb\n"],
    ["add at start", "b\n", "a\nb\n"],
    ["no final newline kept", "a\nb", "a\nc"],
    ["final newline added", "a\nb", "a\nb\n"],
    ["final newline removed", "a\nb\n", "a\nb"],
    ["create file", "", "new\n"],
    ["delete all", "x\ny\n", ""],
    ["crlf lines are kept as text", "a\r\nb\r\n", "a\r\nc\r\n"],
    ["unicode", "привет\nмир\n", "привет\nдруг\n"],
  ])("%s", (_name, before, after) => roundTrip(before, after));

  it("separates far-apart changes into hunks and merges near ones", () => {
    const before = Array.from({ length: 40 }, (_, i) => `l${i}`).join("\n") + "\n";
    const after = before.replace("l2\n", "L2\n").replace("l30\n", "L30\n");
    const diff = createUnifiedDiff("f", before, after);
    expect(diff.match(/^@@/gm)?.length).toBe(2);
    const near = before.replace("l2\n", "L2\n").replace("l6\n", "L6\n");
    expect(createUnifiedDiff("f", before, near).match(/^@@/gm)?.length).toBe(1);
  });

  it("writes git-style headers", () => {
    const d = createUnifiedDiff("src/a.ts", "x\n", "y\n");
    expect(d.split("\n").slice(0, 3)).toEqual(["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,1 @@"]);
  });

  it("survives 300 random edit scripts", () => {
    const rand = rng(42);
    const words = ["model", "gpt-4o", "temperature", "", "  x", "}", "{", "return"];
    for (let t = 0; t < 300; t++) {
      const n = Math.floor(rand() * 30);
      const a = Array.from({ length: n }, () => words[Math.floor(rand() * words.length)]!);
      const b = [...a];
      const ops = Math.floor(rand() * 6);
      for (let k = 0; k < ops; k++) {
        const at = Math.floor(rand() * (b.length + 1));
        const r = rand();
        if (r < 0.4) b.splice(at, 1);
        else if (r < 0.8) b.splice(at, 0, words[Math.floor(rand() * words.length)]!);
        else b[at] = "changed";
      }
      const eolA = rand() < 0.8;
      const eolB = rand() < 0.8;
      const A = a.length ? a.join("\n") + (eolA ? "\n" : "") : "";
      const B = b.length ? b.join("\n") + (eolB ? "\n" : "") : "";
      roundTrip(A, B);
    }
  });
});

describe("parseUnifiedDiff", () => {
  it("reads git diff output with extra headers", () => {
    const d = [
      "diff --git a/x.py b/x.py",
      "index 111..222 100644",
      "--- a/x.py",
      "+++ b/x.py",
      "@@ -1,2 +1,2 @@",
      " import openai",
      '-m = "whisper-1"',
      '+m = "gpt-transcribe"',
      "",
    ].join("\n");
    const [fp] = parseUnifiedDiff(d);
    expect(fp).toMatchObject({ oldPath: "x.py", newPath: "x.py" });
    expect(fp!.hunks[0]!.lines.map((l) => l.op).join("")).toBe(" -+");
  });
  it("defaults missing counts to 1", () => {
    const [fp] = parseUnifiedDiff("--- a/f\n+++ b/f\n@@ -3 +3 @@\n-a\n+b\n");
    expect(fp!.hunks[0]).toMatchObject({ oldStart: 3, oldLines: 1, newLines: 1 });
  });
  it("accepts an empty context line with its space dropped", () => {
    const [fp] = parseUnifiedDiff("--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n");
    expect(applyFilePatch("a\n\nb\n", fp!).text).toBe("a\n\nc\n");
  });
  it("reads /dev/null as create and delete", () => {
    expect(parseUnifiedDiff("--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+hi\n")[0]).toMatchObject({ oldPath: null, newPath: "n.txt" });
    expect(parseUnifiedDiff("--- a/n.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-hi\n")[0]).toMatchObject({ oldPath: "n.txt", newPath: null });
  });
  it.each([
    ["no diff at all", "just some text"],
    ["--- without +++", "--- a/f\n@@ -1 +1 @@\n"],
    ["header without hunks", "--- a/f\n+++ b/f\n"],
    ["hunk shorter than its header", "--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n"],
    ["both /dev/null", "--- /dev/null\n+++ /dev/null\n@@ -0,0 +0,0 @@\n"],
  ])("rejects %s", (_n, d) => expect(() => parseUnifiedDiff(d)).toThrow(PatchError));
});

describe("applyFilePatch refuses drift", () => {
  const file = ["import os", "client = OpenAI()", 'model = "gpt-4o"', "print(model)", ""].join("\n");
  const hunk = (ctxFirst: string) =>
    parseUnifiedDiff(`--- a/f\n+++ b/f\n@@ -2,2 +2,2 @@\n ${ctxFirst}\n-model = "gpt-4o"\n+model = "gpt-6-luna"\n`)[0]!;

  it("applies at the stated line", () => {
    const r = applyFilePatch(file, hunk("client = OpenAI()"));
    expect(r.text).toContain('"gpt-6-luna"');
    expect(r.offsets).toEqual([0]);
  });
  it("moves a hunk whose line numbers are off but whose text is unique", () => {
    const shifted = "# header\n# header 2\n" + file;
    const r = applyFilePatch(shifted, hunk("client = OpenAI()"));
    expect(r.offsets).toEqual([2]);
    expect(r.text).toContain('"gpt-6-luna"');
  });
  it("refuses when a context line differs (no fuzz)", () => {
    expect(() => applyFilePatch(file, hunk("client = OpenAI(api_key=k)"))).toThrow(/context does not match/);
  });
  it("refuses when the old line is already gone (patch applied twice)", () => {
    const once = applyFilePatch(file, hunk("client = OpenAI()")).text;
    expect(() => applyFilePatch(once, hunk("client = OpenAI()"))).toThrow(PatchError);
  });
  it("refuses an ambiguous match", () => {
    const dup = "x\nA\nB\nx\nx\nx\nA\nB\n";
    const fp = parseUnifiedDiff("--- a/f\n+++ b/f\n@@ -4,2 +4,2 @@\n A\n-B\n+C\n")[0]!;
    // stated line 4 sits between the two copies (lines 2 and 7), 2 and 3 away: nearest wins
    expect(applyFilePatch(dup, fp).text).toBe("x\nA\nC\nx\nx\nx\nA\nB\n");
    const fp2 = parseUnifiedDiff("--- a/f\n+++ b/f\n@@ -5,2 +5,2 @@\n A\n-B\n+C\n")[0]!;
    const sym = "x\nx\nA\nB\nx\nx\nA\nB\n"; // copies at lines 3 and 7, stated 5: equally near
    expect(() => applyFilePatch(sym, fp2)).toThrow(/2 places/);
  });
  it("refuses to create a file that exists", () => {
    const fp = parseUnifiedDiff("--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+x\n")[0]!;
    expect(() => applyFilePatch("already\n", fp)).toThrow(/already exists/);
  });
  it("applies several hunks with the running line delta", () => {
    const before = Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n") + "\n";
    const after = before.replace("l1\n", "l1\nnew-a\nnew-b\n").replace("l25\n", "");
    expect(applyFilePatch(before, parseUnifiedDiff(createUnifiedDiff("f", before, after))[0]!).text).toBe(after);
  });
});

describe("applyEdits", () => {
  it("applies non-overlapping edits in any order", () => {
    expect(applyEdits("abcdef", [{ start: 4, end: 5, replacement: "E" }, { start: 0, end: 1, replacement: "A" }])).toBe("AbcdEf");
  });
  it("dedupes an identical edit from two detectors", () => {
    const e = { start: 1, end: 2, replacement: "X" };
    expect(applyEdits("abc", [e, { ...e }])).toBe("aXc");
  });
  it("throws on overlap and out of range", () => {
    expect(() => applyEdits("abc", [{ start: 0, end: 2, replacement: "" }, { start: 1, end: 3, replacement: "" }])).toThrow(/overlap/);
    expect(() => applyEdits("abc", [{ start: 2, end: 9, replacement: "" }])).toThrow(/outside/);
  });
});

describe("workspace patching", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sf-patch-"));
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/a.py"), 'MODEL = "whisper-1"\n');
    await writeFile(join(root, "src/b.py"), 'VOICE = "onyx"\n');
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("refuses paths that leave the repo or touch .git", () => {
    expect(() => safePath(root, "../x")).toThrow(/escapes/);
    expect(() => safePath(root, "/etc/passwd")).toThrow(/not allowed/);
    expect(() => safePath(root, ".git/hooks/pre-commit")).toThrow(/\.git/);
    expect(() => safePath(root, "")).toThrow();
    expect(safePath(root, "src/a.py")).toBe(join(root, "src/a.py"));
  });

  it("is all or nothing across files", async () => {
    const good = createUnifiedDiff("src/a.py", 'MODEL = "whisper-1"\n', 'MODEL = "gpt-transcribe"\n');
    const bad = createUnifiedDiff("src/b.py", 'VOICE = "fable"\n', 'VOICE = "ash"\n');
    await expect(applyPatch(root, good + bad)).rejects.toThrow(PatchError);
    expect(await readFile(join(root, "src/a.py"), "utf8")).toBe('MODEL = "whisper-1"\n');
  });

  it("applies, creates and deletes", async () => {
    const d =
      createUnifiedDiff("src/a.py", 'MODEL = "whisper-1"\n', 'MODEL = "gpt-transcribe"\n') +
      createUnifiedDiff("tests/test_new.py", "", "def test_x():\n    pass\n") +
      createUnifiedDiff("src/b.py", 'VOICE = "onyx"\n', "");
    const changes = await applyPatch(root, d);
    expect(changes.map((c) => c.path)).toEqual(["src/a.py", "tests/test_new.py", "src/b.py"]);
    expect(await readFile(join(root, "src/a.py"), "utf8")).toContain("gpt-transcribe");
    expect(await readFile(join(root, "tests/test_new.py"), "utf8")).toContain("def test_x");
    await expect(readFile(join(root, "src/b.py"), "utf8")).rejects.toThrow();
  });

  it("refuses a file listed twice and a missing file", async () => {
    const one = createUnifiedDiff("src/a.py", 'MODEL = "whisper-1"\n', 'MODEL = "x"\n');
    await expect(planPatch(root, one + one)).rejects.toThrow(/twice/);
    await expect(planPatch(root, createUnifiedDiff("src/zz.py", "a\n", "b\n"))).rejects.toThrow(/does not exist/);
  });

  it("diffOf rebuilds an applicable diff", async () => {
    const changes = await planPatch(root, createUnifiedDiff("src/a.py", 'MODEL = "whisper-1"\n', 'MODEL = "gpt-transcribe"\n'));
    expect(diffOf(changes)).toContain('+MODEL = "gpt-transcribe"');
  });
});
