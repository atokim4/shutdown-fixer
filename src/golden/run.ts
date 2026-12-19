/**
 * `npm run golden`: re-run the tool on the six hand-checked PR heads and score it.
 *
 *   tsx src/golden/run.ts [--set golden|golden/heldout] [--only id,id] [--scan-only] [--clones DIR] [--keep] [--out DIR] [--strict]
 *
 * Each repo is fetched fresh (`git fetch --depth 1 <url> <sha>`) into <clones>/sf-golden-<id>. An existing
 * clone is reused only when HEAD is the pinned SHA and the work tree is clean, so a checkout that carries
 * someone's local patches can never be scored. Clones made by this run are deleted unless --keep.
 * --scan-only skips the agent and the probes (fast, for labeling); RESULTS.md is only written for full runs.
 * --strict exits 1 when any finding is unlabeled or any label entry matched nothing.
 * --set picks the folder with manifest.json and labels.json (default golden; golden/heldout is the untuned set).
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { scanRepo } from "../detect/scan.ts";
import { fixRepo } from "../fix.ts";
import type { Verdict } from "../proof/probe.ts";
import { renderResults, scoreRepo, toScored, totals, validateLabels, type LabelsFile, type Manifest, type ManifestRepo, type RepoScore, type RunMeta, type ScoredFinding } from "./score.ts";

const run = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const AS_OF = "2027-03-01";

async function git(dir: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", dir, ...args], { maxBuffer: 64 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return stdout.trim();
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Returns the clone dir and whether this call created it. */
export async function checkout(repo: ManifestRepo, clones: string): Promise<{ dir: string; fresh: boolean }> {
  const dir = join(clones, `sf-golden-${repo.id}`);
  if (await exists(join(dir, ".git"))) {
    const head = await git(dir, "rev-parse", "HEAD").catch(() => "");
    const dirty = await git(dir, "status", "--porcelain", "--untracked-files=all").catch(() => "?");
    if (head === repo.head && dirty === "") return { dir, fresh: false };
    throw new Error(`${dir} exists but is not a clean checkout of ${repo.head} (HEAD ${head || "?"}${dirty ? ", dirty" : ""}); delete it first`);
  }
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q");
  await git(dir, "fetch", "-q", "--depth", "1", repo.repo, repo.head);
  await git(dir, "checkout", "-q", "FETCH_HEAD");
  const head = await git(dir, "rev-parse", "HEAD");
  if (head !== repo.head) throw new Error(`${repo.id}: fetched ${head}, expected ${repo.head}`);
  return { dir, fresh: true };
}

interface Baseline {
  label: string;
  generatedOn: string;
  findings: Record<string, ScoredFinding[]>;
  verdicts: Record<string, Partial<Record<Verdict, number>>>;
}

interface RepoRun {
  meta: RunMeta;
  findings: ScoredFinding[];
}

async function runOne(repo: ManifestRepo, dir: string, scanOnly: boolean): Promise<RepoRun> {
  const t0 = performance.now();
  if (scanOnly) {
    const scan = await scanRepo(dir, { minConfidence: "medium" });
    return {
      meta: { id: repo.id, filesScanned: scan.filesScanned, seconds: (performance.now() - t0) / 1000, verdicts: {} },
      findings: scan.findings.map((f) => toScored(f, null)),
    };
  }
  // the deterministic fixer needs about one call per finding plus paging; give it room on big repos
  const r = await fixRepo(dir, { asOf: AS_OF, budget: { maxSteps: 400, maxToolCalls: 4000, maxTokens: 50_000_000 } });
  const verdicts: Partial<Record<Verdict, number>> = {};
  for (const p of r.proofs) verdicts[p.verdict] = (verdicts[p.verdict] ?? 0) + 1;
  return {
    meta: { id: repo.id, filesScanned: r.scan.filesScanned, seconds: (performance.now() - t0) / 1000, verdicts },
    findings: r.scan.findings.map((f, i) => toScored(f, r.proofs[i]?.verdict ?? null)),
  };
}

export async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      only: { type: "string" },
      "scan-only": { type: "boolean" },
      clones: { type: "string" },
      keep: { type: "boolean" },
      out: { type: "string" },
      strict: { type: "boolean" },
      "save-baseline": { type: "string" },
      set: { type: "string" },
    },
  });
  const goldenDir = resolve(ROOT, values.set ?? "golden");
  const outDir = resolve(values.out ?? goldenDir);
  const manifest = JSON.parse(await readFile(join(goldenDir, "manifest.json"), "utf8")) as Manifest;
  const labels = JSON.parse(await readFile(join(goldenDir, "labels.json"), "utf8")) as LabelsFile;
  const problems = validateLabels(labels, manifest);
  if (problems.length) {
    for (const p of problems) console.error(`labels.json: ${p}`);
    return 2;
  }
  const only = values.only?.split(",").map((s) => s.trim());
  const repos = manifest.repos.filter((r) => !only || only.includes(r.id));
  const clones = resolve(values.clones ?? tmpdir());
  const scores: RepoScore[] = [];
  const metas: RunMeta[] = [];
  const raw: Record<string, ScoredFinding[]> = {};
  for (const repo of repos) {
    const { dir, fresh } = await checkout(repo, clones);
    try {
      const r = await runOne(repo, dir, values["scan-only"] ?? false);
      const s = scoreRepo(repo, r.findings, labels.repos[repo.id] ?? []);
      scores.push(s);
      metas.push(r.meta);
      raw[repo.id] = r.findings;
      const caught = s.humans.filter((h) => h.caught).length;
      console.log(
        `${repo.id.padEnd(11)} ${String(r.findings.length).padStart(4)} findings  humans ${caught}/${s.humans.length}  ` +
          `breaks ${s.byLabel.breaks} stale ${s.byLabel.stale} keep ${s.byLabel.keep} wrong ${s.byLabel.wrong}  harmful ${s.harmfulEdits}  unlabeled ${s.unlabeled.length}  ${r.meta.seconds.toFixed(1)}s`,
      );
    } finally {
      if (fresh && !values.keep) await rm(dir, { recursive: true, force: true });
    }
  }
  const t = totals(scores);
  console.log(
    `\nprimary caught ${t.primaryCaught}/${t.primary} (in registry ${t.primaryInRegistryCaught}/${t.primaryInRegistry}), proven ${t.proven}; ` +
      `findings ${t.findings}, precision ${t.precision === null ? "n/a" : (t.precision * 100).toFixed(1) + "%"}, actionable ${t.actionable === null ? "n/a" : (t.actionable * 100).toFixed(1) + "%"}, harmful edits ${t.harmfulEdits}, unlabeled ${t.unlabeled}`,
  );
  const baselinePath = join(goldenDir, "baseline.json");
  const baseline = (await exists(baselinePath)) ? (JSON.parse(await readFile(baselinePath, "utf8")) as Baseline) : null;
  let bad = false;
  for (const s of scores) {
    for (const f of s.unlabeled.slice(0, 40)) console.log(`  unlabeled ${s.id} ${f.ruleId} ${f.file}:${f.line} [${f.match}]`);
    if (s.unlabeled.length > 40) console.log(`  ... ${s.unlabeled.length - 40} more unlabeled in ${s.id}`);
    if (s.unlabeled.length) bad = true;
    // an entry is dead when it labels nothing in this run and nothing in the frozen baseline
    const baseHits = baseline ? scoreRepo(manifest.repos.find((r) => r.id === s.id)!, baseline.findings[s.id] ?? [], labels.repos[s.id] ?? []).labelHits : [];
    s.labelHits.forEach((n, i) => {
      if (n === 0 && !baseHits[i]) {
        console.log(`  label entry ${s.id}[${i}] matched nothing (${labels.repos[s.id]![i]!.file})`);
        bad = true;
      }
    });
  }
  await mkdir(outDir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  const version = (JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
  if (values["save-baseline"] && !values["scan-only"] && !only) {
    // raw findings, not scores: the baseline is re-scored with the current labels every time
    const base: Baseline = { label: values["save-baseline"], generatedOn: day, findings: raw, verdicts: Object.fromEntries(metas.map((m) => [m.id, m.verdicts])) };
    await writeFile(join(goldenDir, "baseline.json"), JSON.stringify(base) + "\n");
    console.log(`wrote ${join(goldenDir, "baseline.json")}`);
  } else if (!values["scan-only"] && !only) {
    const before = baseline ? { label: baseline.label, scores: manifest.repos.map((r) => scoreRepo(r, baseline.findings[r.id] ?? [], labels.repos[r.id] ?? [])) } : undefined;
    await writeFile(join(outDir, "RESULTS.md"), renderResults(manifest, scores, metas, { version, generatedOn: day, asOf: AS_OF }, labels.misses, before));
    await writeFile(
      join(outDir, "results.json"),
      JSON.stringify({ version, generatedOn: day, asOf: AS_OF, totals: t, repos: scores.map((s) => ({ ...s, meta: metas.find((m) => m.id === s.id) })) }, null, 2) + "\n",
    );
    console.log(`wrote ${join(outDir, "RESULTS.md")}`);
  }
  if (process.env.GOLDEN_DUMP) await writeFile(process.env.GOLDEN_DUMP, JSON.stringify(raw, null, 1));
  return values.strict && bad ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exitCode = 2;
    },
  );
}
