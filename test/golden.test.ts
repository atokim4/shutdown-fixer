import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RULES } from "../src/registry/rules.ts";
import {
  labelIndex,
  pathMatches,
  renderResults,
  scoreRepo,
  totals,
  validateLabels,
  type LabelEntry,
  type LabelsFile,
  type Manifest,
  type ManifestRepo,
  type ScoredFinding,
} from "../src/golden/score.ts";

const repo: ManifestRepo = {
  id: "demo",
  repo: "https://example.invalid/demo.git",
  pr: 1,
  head: "0".repeat(40),
  language: "python",
  shutdown: "gpt-4o (2027-01-14)",
  findings: [
    { id: "demo-H1", summary: "default model", files: ["app/llm.py"], rules: ["OAI-2027-01-14-GPT4O"] },
    { id: "demo-H2", summary: "error mapping", files: ["app/errors.py"], rules: [] },
    { id: "demo-H3", summary: "url", files: ["app/url.py"], rules: ["OAI-2027-01-14-GPT4O"], secondary: true },
  ],
};

const f = (file: string, line: number, extra: Partial<ScoredFinding> = {}): ScoredFinding => ({
  ruleId: "OAI-2027-01-14-GPT4O",
  file,
  line,
  match: "gpt-4o",
  hasEdit: true,
  verdict: "fail-pass",
  ...extra,
});

const labels: LabelEntry[] = [
  { file: "^app/prices\\.py$", label: "keep", why: "price table entry" },
  { file: "^docs/", label: "stale", why: "docs example" },
  { file: "^app/", rule: "OAI-2027-01-14-GPT4O", line: 9, label: "breaks", why: "another default" },
  { file: "^app/", match: "^o3$", label: "wrong", why: "css class" },
];

describe("pathMatches", () => {
  it("matches exact paths and paths under a sub-package, not partial names", () => {
    expect(pathMatches("server/manager.py", "server/manager.py")).toBe(true);
    expect(pathMatches("coworker/server/manager.py", "server/manager.py")).toBe(true);
    expect(pathMatches("coworker/myserver/manager.py", "server/manager.py")).toBe(false);
    expect(pathMatches("server/manager.pyc", "server/manager.py")).toBe(false);
  });
});

describe("labelIndex", () => {
  it("takes the first entry whose file, rule, match and line all fit", () => {
    expect(labelIndex(labels, f("app/prices.py", 3))).toBe(0);
    expect(labelIndex(labels, f("docs/a.md", 3))).toBe(1);
    expect(labelIndex(labels, f("app/other.py", 9))).toBe(2);
    expect(labelIndex(labels, f("app/other.py", 10))).toBe(-1);
    expect(labelIndex(labels, f("app/x.html", 1, { match: "o3" }))).toBe(3);
  });

  it("names the bad entry when a regex does not compile", () => {
    expect(() => labelIndex([{ file: "(", label: "keep", why: "broken entry" }], f("a", 1), "demo")).toThrow(/demo\[0\]\.file/);
  });
});

describe("scoreRepo", () => {
  const findings = [
    f("pkg/app/llm.py", 4, { verdict: "unpatched" }),
    f("pkg/app/llm.py", 5),
    f("app/prices.py", 2),
    f("app/prices.py", 3, { hasEdit: false }),
    f("docs/a.md", 1, { hasEdit: false }),
    f("app/other.py", 9),
    f("app/x.html", 1, { match: "o3" }),
    f("app/unknown.py", 7),
  ];
  const s = scoreRepo(repo, findings, labels);

  it("catches a human finding by rule and file, proven when any match is fail-pass", () => {
    const h1 = s.humans.find((h) => h.id === "demo-H1")!;
    expect(h1).toMatchObject({ caught: true, proven: true, inRegistry: true });
    expect(h1.matchedBy).toEqual(["pkg/app/llm.py:4 OAI-2027-01-14-GPT4O", "pkg/app/llm.py:5 OAI-2027-01-14-GPT4O"]);
  });

  it("reports findings outside the registry as not caught", () => {
    expect(s.humans.find((h) => h.id === "demo-H2")).toMatchObject({ caught: false, inRegistry: false, proven: false });
  });

  it("counts labels, harmful edits and unlabeled findings", () => {
    expect(s.byLabel).toEqual({ human: 2, breaks: 1, stale: 1, keep: 2, wrong: 1 });
    // prices.py:2 (keep, edit) and x.html (wrong, edit); prices.py:3 has no edit
    expect(s.harmfulEdits).toBe(2);
    expect(s.unlabeled.map((u) => `${u.file}:${u.line}`)).toEqual(["app/unknown.py:7"]);
    expect(s.labelHits).toEqual([2, 1, 1, 1]);
  });

  it("proven needs a fail-pass verdict", () => {
    const only = scoreRepo(repo, [f("app/llm.py", 1, { verdict: "text-only" })], labels);
    expect(only.humans[0]).toMatchObject({ caught: true, proven: false });
  });
});

describe("totals", () => {
  it("counts primary findings only, and precision over labeled findings", () => {
    const s = scoreRepo(repo, [f("app/llm.py", 1), f("app/prices.py", 2), f("docs/a.md", 1), f("app/url.py", 1), f("zzz", 1)], labels);
    const t = totals([s]);
    expect(t.primary).toBe(2);
    expect(t.primaryCaught).toBe(1);
    expect(t.primaryInRegistry).toBe(1);
    // app/url.py matches the secondary human finding, so it counts as a human match
    expect(t.byLabel.human).toBe(2);
    expect(t.unlabeled).toBe(1);
    // labeled = 4: human 2 + stale 1 are precise, keep 1 is not
    expect(t.precision).toBeCloseTo(3 / 4);
    expect(t.actionable).toBeCloseTo(2 / 4);
  });

  it("gives null ratios when there is nothing to score", () => {
    expect(totals([scoreRepo(repo, [], labels)])).toMatchObject({ findings: 0, precision: null, actionable: null });
  });
});

describe("validateLabels", () => {
  const manifest: Manifest = { checkedOn: "2026-12-19", repos: [repo] };
  it("flags unknown repos, unknown labels, missing reasons and bad regexes", () => {
    const bad = {
      repos: {
        nope: [],
        demo: [
          { file: "a", label: "maybe", why: "unknown label" },
          { file: "b", label: "keep", why: "" },
          { file: "[", label: "keep", why: "bad regex here" },
        ],
      },
    } as unknown as LabelsFile;
    const problems = validateLabels(bad, manifest);
    expect(problems).toHaveLength(4);
    expect(problems.join("\n")).toMatch(/unknown repo nope[\s\S]*unknown label maybe[\s\S]*needs a reason[\s\S]*bad regex/);
  });
});

describe("renderResults", () => {
  it("writes the recall table, the totals, the before/after table and the misses with notes", () => {
    const manifest: Manifest = { checkedOn: "2026-12-19", repos: [repo] };
    const after = scoreRepo(repo, [f("app/llm.py", 1), f("docs/a.md", 1)], labels);
    const before = scoreRepo(repo, [f("app/llm.py", 1), f("app/prices.py", 2)], labels);
    const md = renderResults(manifest, [after], [{ id: "demo", filesScanned: 10, seconds: 1.2, verdicts: { "fail-pass": 1 } }], { version: "9.9.9", generatedOn: "2026-12-19", asOf: "2027-03-01" }, { "demo-H2": "no id to match" }, { label: "v0 (untuned)", scores: [before] });
    expect(md).toContain("| demo-H1 | demo #1 | yes | yes | yes | app/llm.py:1 OAI-2027-01-14-GPT4O |");
    expect(md).toContain("| demo-H2 | demo #1 | no | **no** | no |  |");
    expect(md).toContain("Primary findings caught: **1/2**");
    expect(md).toContain("| v0 (untuned) | 1/2 | 2 | 50% | 50% | 1 | 0 |");
    expect(md).toContain("| 9.9.9 (this run) | 1/2 | 2 | 100% | 50% | 0 | 0 |");
    expect(md).toContain("Why missed: no id to match");
    expect(md).toContain("- **demo-H3** (secondary): url");
  });
});

describe.each(["golden", "golden/heldout"])("the committed %s files", (set) => {
  const manifest = JSON.parse(readFileSync(new URL(`../${set}/manifest.json`, import.meta.url), "utf8")) as Manifest;
  const committed = JSON.parse(readFileSync(new URL(`../${set}/labels.json`, import.meta.url), "utf8")) as LabelsFile;
  const known = new Set(RULES.map((r) => r.id));

  it("labels.json is valid against the manifest", () => {
    expect(validateLabels(committed, manifest)).toEqual([]);
  });

  it("every manifest rule exists in the registry and every head is a full SHA", () => {
    for (const r of manifest.repos) {
      expect(r.head).toMatch(/^[0-9a-f]{40}$/);
      for (const h of r.findings) for (const id of h.rules) expect(known.has(id), `${h.id}: ${id}`).toBe(true);
    }
  });

  it("every miss note belongs to a human finding", () => {
    const ids = new Set(manifest.repos.flatMap((r) => r.findings.map((h) => h.id)));
    for (const id of Object.keys(committed.misses ?? {})) expect(ids.has(id), id).toBe(true);
  });
});

describe("held-out set", () => {
  const manifest = JSON.parse(readFileSync(new URL("../golden/heldout/manifest.json", import.meta.url), "utf8")) as Manifest;
  const golden = JSON.parse(readFileSync(new URL("../golden/manifest.json", import.meta.url), "utf8")) as Manifest;

  it("shares no repo with the tuning set", () => {
    const tuned = new Set(golden.repos.map((r) => r.repo.toLowerCase()));
    for (const r of manifest.repos) expect(tuned.has(r.repo.toLowerCase()), r.repo).toBe(false);
  });

  it("renders its own title and intro", () => {
    const md = renderResults(manifest, [], [], { version: "9.9.9", generatedOn: "2026-12-19", asOf: "2027-03-01" });
    expect(md.startsWith("# Held-out set results\n")).toBe(true);
    expect(md).toContain("base commit of a public retirement PR");
    expect(md).not.toContain("pinned PR head");
  });
});
