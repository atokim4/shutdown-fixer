/**
 * Golden-set scoring. Pure functions: no git, no network, no file system.
 *
 * Recall: a human finding counts as caught when a tool finding with one of its `rules` lands in one of its
 * `files`. Manifest paths may be written relative to a sub-package, so a tool path also matches when it ends
 * with "/" + the manifest path. A caught finding counts as proven when one of the matching tool findings got a
 * fail-pass verdict from the contract probe.
 *
 * Precision: every tool finding that is not a human match gets a hand label from labels.json (first matching
 * entry wins). Labels:
 *   breaks  the value reaches a live request that fails after the shutdown date (default model, request field)
 *   stale   the id really is retiring, but here it is a catalog entry, UI copy, docs, example or test fixture
 *   keep    the id has to stay as is (price table, prefix/capability check, legacy-migration code, comment
 *           about naming); flagging it is noise and swapping it would be a bug
 *   wrong   the rule does not apply at all (other provider, not a model id, already handled)
 * A tool finding that carries an automatic edit on a `keep` or `wrong` line is a harmful edit: the
 * deterministic fixer would apply it.
 */
import type { Finding } from "../detect/types.ts";
import type { Verdict } from "../proof/probe.ts";

export const LABELS = ["breaks", "stale", "keep", "wrong"] as const;
export type Label = (typeof LABELS)[number];

export interface HumanFinding {
  id: string;
  summary: string;
  files: string[];
  rules: string[];
  secondary?: boolean;
  raisedBy?: string;
  proof?: string;
}

export interface ManifestRepo {
  id: string;
  repo: string;
  pr: number;
  head: string;
  language: string;
  shutdown: string;
  findings: HumanFinding[];
}

export interface Manifest {
  about?: string;
  /** RESULTS.md heading and intro line; defaults describe the hand-checked golden set. */
  title?: string;
  intro?: string;
  /** What the before/after table means for this set. */
  baselineNote?: string;
  /** Appended to the "this run" row label, e.g. to say the set is no longer held-out for this build. */
  afterLabel?: string;
  checkedOn: string;
  repos: ManifestRepo[];
}

export interface LabelEntry {
  /** Regex on the repo-relative path. */
  file: string;
  /** Regex on the rule id. Default: any. */
  rule?: string;
  /** Regex on the matched text. Default: any. */
  match?: string;
  /** Exact 1-based line. Default: any. */
  line?: number;
  label: Label;
  why: string;
}

export interface LabelsFile {
  repos: Record<string, LabelEntry[]>;
  /** Why each missed human finding was missed, checked by hand against the code. */
  misses?: Record<string, string>;
}

/** What the scorer needs from one tool finding (a Finding plus the verdict of its re-proof). */
export interface ScoredFinding {
  ruleId: string;
  file: string;
  line: number;
  match: string;
  hasEdit: boolean;
  verdict: Verdict | null;
}

export interface HumanResult {
  id: string;
  secondary: boolean;
  inRegistry: boolean;
  caught: boolean;
  proven: boolean;
  /** "file:line rule" of the tool findings that matched. */
  matchedBy: string[];
}

export interface RepoScore {
  id: string;
  findings: number;
  humans: HumanResult[];
  byLabel: Record<Label | "human", number>;
  harmfulEdits: number;
  unlabeled: ScoredFinding[];
  /** Index into the repo's label list -> how many findings it labeled (to spot dead entries). */
  labelHits: number[];
}

export interface Totals {
  primary: number;
  primaryCaught: number;
  primaryInRegistry: number;
  primaryInRegistryCaught: number;
  proven: number;
  findings: number;
  byLabel: Record<Label | "human", number>;
  harmfulEdits: number;
  unlabeled: number;
  /** (human + breaks + stale) / findings, or null with no findings. */
  precision: number | null;
  /** (human + breaks) / findings. */
  actionable: number | null;
}

export function toScored(f: Finding, verdict: Verdict | null): ScoredFinding {
  return { ruleId: f.ruleId, file: f.file, line: f.line, match: f.match, hasEdit: Boolean(f.edit), verdict };
}

export function pathMatches(toolPath: string, manifestPath: string): boolean {
  return toolPath === manifestPath || toolPath.endsWith("/" + manifestPath);
}

function compile(re: string, where: string): RegExp {
  try {
    return new RegExp(re);
  } catch (e) {
    throw new Error(`bad regex in ${where}: ${re} (${(e as Error).message})`);
  }
}

/** First matching label entry index, or -1. */
export function labelIndex(entries: LabelEntry[], f: ScoredFinding, repoId = "?"): number {
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (!compile(e.file, `${repoId}[${i}].file`).test(f.file)) continue;
    if (e.rule !== undefined && !compile(e.rule, `${repoId}[${i}].rule`).test(f.ruleId)) continue;
    if (e.match !== undefined && !compile(e.match, `${repoId}[${i}].match`).test(f.match)) continue;
    if (e.line !== undefined && e.line !== f.line) continue;
    return i;
  }
  return -1;
}

export function validateLabels(labels: LabelsFile, manifest: Manifest): string[] {
  const problems: string[] = [];
  const ids = new Set(manifest.repos.map((r) => r.id));
  for (const [repo, entries] of Object.entries(labels.repos)) {
    if (!ids.has(repo)) problems.push(`labels for unknown repo ${repo}`);
    entries.forEach((e, i) => {
      if (!LABELS.includes(e.label)) problems.push(`${repo}[${i}]: unknown label ${String(e.label)}`);
      if (!e.why || e.why.trim().length < 8) problems.push(`${repo}[${i}]: every label needs a reason`);
      for (const k of ["file", "rule", "match"] as const) {
        const v = e[k];
        if (v === undefined) continue;
        try {
          new RegExp(v);
        } catch {
          problems.push(`${repo}[${i}].${k}: bad regex ${v}`);
        }
      }
    });
  }
  return problems;
}

const emptyCounts = (): Record<Label | "human", number> => ({ human: 0, breaks: 0, stale: 0, keep: 0, wrong: 0 });

export function scoreRepo(repo: ManifestRepo, findings: ScoredFinding[], entries: LabelEntry[] = []): RepoScore {
  const humans: HumanResult[] = repo.findings.map((h) => {
    const hits = findings.filter((f) => h.rules.includes(f.ruleId) && h.files.some((p) => pathMatches(f.file, p)));
    return {
      id: h.id,
      secondary: Boolean(h.secondary),
      inRegistry: h.rules.length > 0,
      caught: hits.length > 0,
      proven: hits.some((f) => f.verdict === "fail-pass"),
      matchedBy: hits.map((f) => `${f.file}:${f.line} ${f.ruleId}`),
    };
  });
  const isHuman = (f: ScoredFinding) => repo.findings.some((h) => h.rules.includes(f.ruleId) && h.files.some((p) => pathMatches(f.file, p)));
  const byLabel = emptyCounts();
  const labelHits = entries.map(() => 0);
  const unlabeled: ScoredFinding[] = [];
  let harmfulEdits = 0;
  for (const f of findings) {
    if (isHuman(f)) {
      byLabel.human++;
      continue;
    }
    const i = labelIndex(entries, f, repo.id);
    if (i < 0) {
      unlabeled.push(f);
      continue;
    }
    labelHits[i]!++;
    const label = entries[i]!.label;
    byLabel[label]++;
    if (f.hasEdit && (label === "keep" || label === "wrong")) harmfulEdits++;
  }
  return { id: repo.id, findings: findings.length, humans, byLabel, harmfulEdits, unlabeled, labelHits };
}

export function totals(scores: RepoScore[]): Totals {
  const byLabel = emptyCounts();
  let findings = 0;
  let harmfulEdits = 0;
  let unlabeled = 0;
  const primary = scores.flatMap((s) => s.humans).filter((h) => !h.secondary);
  for (const s of scores) {
    findings += s.findings;
    harmfulEdits += s.harmfulEdits;
    unlabeled += s.unlabeled.length;
    for (const k of Object.keys(byLabel) as (keyof typeof byLabel)[]) byLabel[k] += s.byLabel[k];
  }
  const labeled = findings - unlabeled;
  return {
    primary: primary.length,
    primaryCaught: primary.filter((h) => h.caught).length,
    primaryInRegistry: primary.filter((h) => h.inRegistry).length,
    primaryInRegistryCaught: primary.filter((h) => h.inRegistry && h.caught).length,
    proven: primary.filter((h) => h.proven).length,
    findings,
    byLabel,
    harmfulEdits,
    unlabeled,
    precision: labeled ? (byLabel.human + byLabel.breaks + byLabel.stale) / labeled : null,
    actionable: labeled ? (byLabel.human + byLabel.breaks) / labeled : null,
  };
}

const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(0)}%`);

export interface RunMeta {
  id: string;
  filesScanned: number;
  seconds: number;
  verdicts: Partial<Record<Verdict, number>>;
}

/** RESULTS.md. Generated, never edited by hand. */
export function renderResults(manifest: Manifest, scores: RepoScore[], meta: RunMeta[], info: { version: string; generatedOn: string; asOf: string }, missNotes: Record<string, string> = {}, before?: { label: string; scores: RepoScore[] }): string {
  const t = totals(scores);
  const metaOf = (id: string) => meta.find((m) => m.id === id);
  const repoOf = (id: string) => manifest.repos.find((r) => r.id === id)!;
  const out: string[] = [];
  out.push(`# ${manifest.title ?? "Golden set results"}`, ``);
  out.push(
    `Generated by \`npm run golden\` on ${info.generatedOn} (shutdown-fixer ${info.version}, deterministic fixer, contract as of ${info.asOf}).`,
    manifest.intro ??
      `Each repo is a fresh clone at the pinned PR head. Human findings come from manual fail-without/pass-with checks done before this tool existed (${manifest.checkedOn}).`,
    ``,
  );
  out.push(`## Recall against the human findings`, ``);
  out.push(`| Finding | Repo / PR | In registry | Caught | Proven fail-pass | Matched by |`, `|---|---|---|---|---|---|`);
  for (const s of scores) {
    const r = repoOf(s.id);
    for (const h of s.humans) {
      const by = h.matchedBy.length ? h.matchedBy.slice(0, 2).join("<br>") + (h.matchedBy.length > 2 ? `<br>+${h.matchedBy.length - 2} more` : "") : "";
      out.push(`| ${h.id}${h.secondary ? " (secondary)" : ""} | ${r.id} #${r.pr} | ${h.inRegistry ? "yes" : "no"} | ${h.caught ? "yes" : "**no**"} | ${h.proven ? "yes" : "no"} | ${by} |`);
    }
  }
  out.push(``);
  out.push(
    `Primary findings caught: **${t.primaryCaught}/${t.primary}**. Inside the registry's scope: **${t.primaryInRegistryCaught}/${t.primaryInRegistry}**. ` +
      `Proven by a contract probe: ${t.proven}/${t.primary}.`,
    ``,
  );
  out.push(`## Precision (every tool finding labeled by hand)`, ``);
  out.push(`| Repo | Files | Findings | human match | breaks | stale | keep | wrong | harmful edits | unlabeled | fail-pass probes | seconds |`, `|---|---|---|---|---|---|---|---|---|---|---|---|`);
  for (const s of scores) {
    const m = metaOf(s.id);
    out.push(
      `| ${s.id} | ${m?.filesScanned ?? "?"} | ${s.findings} | ${s.byLabel.human} | ${s.byLabel.breaks} | ${s.byLabel.stale} | ${s.byLabel.keep} | ${s.byLabel.wrong} | ${s.harmfulEdits} | ${s.unlabeled.length} | ${m?.verdicts["fail-pass"] ?? 0} | ${m ? m.seconds.toFixed(0) : "?"} |`,
    );
  }
  out.push(
    `| **total** | | **${t.findings}** | ${t.byLabel.human} | ${t.byLabel.breaks} | ${t.byLabel.stale} | ${t.byLabel.keep} | ${t.byLabel.wrong} | **${t.harmfulEdits}** | ${t.unlabeled} | | |`,
    ``,
  );
  out.push(
    `Precision (human match + breaks + stale): **${pct(t.precision)}**. Actionable (human match + breaks): **${pct(t.actionable)}**. ` +
      `Harmful automatic edits (an edit on a keep/wrong line): **${t.harmfulEdits}**.`,
    ``,
  );
  out.push(
    `Labels: **breaks** = reaches a live request that fails after the date; **stale** = really retiring, but a catalog entry, UI copy, docs, example or test; ` +
      `**keep** = must stay as is (price table, prefix check, legacy migration), so flagging it is noise; **wrong** = the rule does not apply. ` +
      `Labels are regex entries in labels.json next to the manifest, each with a reason.`,
    ``,
  );
  if (before) {
    const b = totals(before.scores);
    out.push(`## Before and after tuning`, ``);
    out.push(
      `The raw findings of the first scored run (${before.label}) are kept in baseline.json next to the manifest and re-scored here with the same labels. ` +
        (manifest.baselineNote ??
          `The registry and detectors were changed after that run, so the "after" column is tuned on these repos; every change was a general rule (no repo names or paths in the detectors).`),
      ``,
    );
    out.push(`| | Primary caught | Findings | Precision | Actionable | Harmful edits | unlabeled |`, `|---|---|---|---|---|---|---|`);
    out.push(`| ${before.label} | ${b.primaryCaught}/${b.primary} | ${b.findings} | ${pct(b.precision)} | ${pct(b.actionable)} | ${b.harmfulEdits} | ${b.unlabeled} |`);
    out.push(`| ${info.version} (this run${manifest.afterLabel ? `, ${manifest.afterLabel}` : ""}) | ${t.primaryCaught}/${t.primary} | ${t.findings} | ${pct(t.precision)} | ${pct(t.actionable)} | ${t.harmfulEdits} | ${t.unlabeled} |`, ``);
  }
  const misses = scores.flatMap((s) => s.humans.filter((h) => !h.caught).map((h) => ({ h, r: repoOf(s.id) })));
  if (misses.length) {
    out.push(`## Misses`, ``);
    for (const { h, r } of misses) {
      const hf = r.findings.find((x) => x.id === h.id)!;
      out.push(`- **${h.id}**${h.secondary ? " (secondary)" : ""}${h.inRegistry ? "" : " (outside the registry)"}: ${hf.summary}`);
      if (missNotes[h.id]) out.push(`  Why missed: ${missNotes[h.id]}`);
    }
    out.push(``);
  }
  return out.join("\n");
}
