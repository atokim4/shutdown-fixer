/**
 * PR body (short, for the maintainer) and REVIEW.md (everything a reviewer needs to trust or reject each change:
 * the exact call, the request we rebuilt from it, what the post-shutdown stub said before and after, the dated
 * vendor source, and the test output).
 */
import type { Disagreement, Finding } from "../detect/types.ts";
import type { FixResult } from "../fix.ts";
import type { ProbeOutcome, ProbeSkip, Proof } from "../proof/probe.ts";
import { getRule } from "../registry/rules.ts";
import type { Rule } from "../registry/types.ts";

const isSkip = (x: ProbeOutcome | ProbeSkip | null): x is ProbeSkip => !!x && "skipped" in x;

function answer(x: ProbeOutcome | ProbeSkip | null): string {
  if (!x) return "not patched";
  if (isSkip(x)) return `skipped: ${x.skipped}`;
  const what = x.status >= 400 ? `${x.status}${x.code ? ` ${x.code}` : ""}` : x.ruleHit ? `${x.status}, but the stub flagged the request` : `${x.status} OK`;
  return what;
}

function when(rule: Rule): string {
  return rule.shutdown ?? rule.dateNote ?? "date not published";
}

/** Markdown table cells cannot hold pipes or newlines. */
function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function fixText(f: Finding): string {
  if (!f.edit) return "not changed";
  if (f.edit.replacement === "") return `drop \`${f.match}\``;
  if (/\n/.test(f.edit.replacement) || f.edit.replacement.length > 80) {
    const lines = f.edit.replacement.split("\n").length;
    const to = getRule(f.ruleId).replacement;
    return `rewrite${to ? ` to ${to}` : ""} (${lines} line${lines === 1 ? "" : "s"}, see PATCH.diff)`;
  }
  return `\`${f.match}\` -> \`${f.edit.replacement}\``;
}

function verdictText(p: Proof): string {
  switch (p.verdict) {
    case "fail-pass":
      return `${answer(p.before)} before, ${answer(p.after)} after`;
    case "unpatched":
      return `${answer(p.before)}, not fixed here`;
    case "still-failing":
      return `still fails after the patch: ${answer(p.after)}`;
    case "passes-without-fix":
      return "stub accepts the original call";
    case "text-only":
      return "text, not a request";
    case "not-probeable":
      return isSkip(p.after) ? p.after.skipped : isSkip(p.before) ? p.before.skipped : "no probe";
  }
}

function sources(findings: readonly Finding[]): string[] {
  const rules = [...new Set(findings.map((f) => f.ruleId))].map(getRule);
  return rules.map((r) => `- ${r.title}: ${r.source.url} (read ${r.source.fetched})`);
}

/** Changed lines where the swap left the same literal twice (["gpt-transcribe", "gpt-transcribe"]). */
export function duplicateLiterals(changes: FixResult["changes"]): string[] {
  const out: string[] = [];
  for (const c of changes) {
    const before = new Set(c.before.split("\n"));
    c.after.split("\n").forEach((line, i) => {
      if (before.has(line)) return;
      const lits = [...line.matchAll(/["'`]([\w./:@-]{2,})["'`]/g)].map((m) => m[1]!);
      const dup = lits.find((l, j) => lits.indexOf(l) !== j);
      if (dup) out.push(`\`${c.path}:${i + 1}\` now lists \`${dup}\` more than once; dedupe it by hand if it is a choice list.`);
    });
  }
  return out;
}

export function prBody(r: FixResult): string {
  const pairs = r.scan.findings.map((f, i) => ({ f, p: r.proofs[i]!, rule: getRule(f.ruleId) }));
  const fixed = pairs.filter((x) => x.p.verdict === "fail-pass");
  const prose = pairs.filter((x) => x.p.verdict === "text-only" && x.f.edit);
  const open = pairs.filter((x) => x.p.verdict !== "fail-pass" && !(x.p.verdict === "text-only" && x.f.edit));
  if (!pairs.length) return "No calls to APIs or models that shut down in the 2027 wave were found.\n";
  const dates = [...new Set(pairs.map((x) => x.rule.shutdown).filter((d): d is string => !!d))].sort();
  const out: string[] = [];
  const span = dates.length > 1 ? `between ${dates[0]} and ${dates[dates.length - 1]}` : dates.length ? `on ${dates[0]}` : "in 2027";
  out.push(
    `${pairs.length} call site${pairs.length === 1 ? "" : "s"} in this repo use${pairs.length === 1 ? "s" : ""} models or endpoints that shut down ${span}. ` +
      (fixed.length
        ? `This PR changes ${fixed.length} of them, and each change was checked against a local server that answers like the vendor API after the shutdown.`
        : "This PR does not change any of them automatically; the list below says why."),
  );
  if (fixed.length) {
    out.push("", "| Where | Shuts down | Change | Post-shutdown API |", "|---|---|---|---|");
    for (const { f, p, rule } of fixed) out.push(`| \`${f.file}:${f.line}\` | ${when(rule)} | ${cell(fixText(f))} | ${cell(verdictText(p))} |`);
  }
  if (prose.length) {
    out.push("", `Text that names these models (labels, examples, messages), updated to match. No API call, so nothing to probe:`, "");
    for (const { f } of prose) out.push(`- \`${f.file}:${f.line}\` ${fixText(f)}`);
  }
  if (open.length) {
    out.push("", "Left for a person to decide:", "");
    for (const { f, p, rule } of open) {
      const reason = r.agent.unresolved.find((u) => r.scan.findings[u.finding] === f)?.reason ?? verdictText(p);
      out.push(`- \`${f.file}:${f.line}\` \`${f.match}\` (${rule.title}): ${reason}`);
    }
  }
  const caveats = [...new Set(fixed.map((x) => x.rule.caveat).filter((c): c is string => !!c)), ...duplicateLiterals(r.changes)];
  if (caveats.length) out.push("", "Worth a look before merging:", "", ...caveats.map((c) => `- ${c}`));
  if (r.testProof) {
    const t = r.testProof;
    out.push(
      "",
      `Repo tests (\`${t.before.argv.join(" ")}\`): exit ${t.before.exitCode ?? t.before.signal} without the fix, exit ${t.after.exitCode ?? t.after.signal} with it (${t.verdict}).`,
    );
  }
  out.push("", "Sources:", "", ...sources(pairs.map((x) => x.f)));
  out.push("", "Details for each call (request sent, response before and after) are in REVIEW.md, generated by shutdown-fixer.");
  return out.join("\n") + "\n";
}

function encodingNote(r: ProbeOutcome["request"]): string {
  const host = r.target === "sf-login" ? ", login.salesforce.com host" : r.target === "sf-my-domain" ? ", My Domain host" : "";
  const enc = r.multipart ? "multipart" : r.encoding === "form" ? "form" : r.encoding === "soap" ? "SOAP" : "";
  return enc || host ? ` (${[enc, host.slice(2)].filter(Boolean).join(", ")})` : "";
}

function requestBlock(x: ProbeOutcome | ProbeSkip | null, label: string): string[] {
  if (!x) return [`${label}: not patched`];
  if (isSkip(x)) return [`${label}: skipped (${x.skipped})`];
  const body = JSON.stringify(x.request.body);
  return [
    `${label}: \`POST ${x.request.path}\`${encodingNote(x.request)} -> **${answer(x)}**${x.message ? `: ${x.message}` : ""}`,
    "",
    "```json",
    body.length > 600 ? body.slice(0, 600) + "..." : body,
    "```",
  ];
}

/** Engine disagreements repeat per file; count them instead of listing hundreds. */
export function collapseDisagreements(ds: readonly Disagreement[]): { engine: string; engineRule: string; reason: string; count: number; example: string }[] {
  const groups = new Map<string, { engine: string; engineRule: string; reason: string; count: number; example: string }>();
  for (const d of ds) {
    const k = `${d.engine}\u0000${d.engineRule}\u0000${d.reason}`;
    const g = groups.get(k);
    if (g) g.count++;
    else groups.set(k, { engine: d.engine, engineRule: d.engineRule, reason: d.reason, count: 1, example: `${d.file}:${d.line}` });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

function tail(s: string, lines = 30): string {
  const all = s.trimEnd().split("\n");
  return all.slice(-lines).join("\n");
}

export function reviewMd(r: FixResult): string {
  const out: string[] = ["# Shutdown review", ""];
  const counts = new Map<string, number>();
  for (const p of r.proofs) counts.set(p.verdict, (counts.get(p.verdict) ?? 0) + 1);
  out.push(
    `Scanned ${r.scan.filesScanned} files on ${r.today}. Stub date: ${r.asOf}. Agent: ${r.agent.model}, stopped by ${r.agent.stop} after ${r.agent.steps} steps and ${r.agent.toolCalls} tool calls` +
      (r.agent.usage.prompt_tokens + r.agent.usage.completion_tokens ? ` (${r.agent.usage.prompt_tokens} prompt + ${r.agent.usage.completion_tokens} completion tokens).` : ".") +
      (r.agent.modelError ? ` The model failed: ${r.agent.modelError}. Edits made before that are below, re-proved on a fresh stub.` : ""),
    "",
    "| Verdict | Findings |",
    "|---|---|",
    ...["fail-pass", "text-only", "still-failing", "unpatched", "passes-without-fix", "not-probeable"].map((v) => `| ${v} | ${counts.get(v) ?? 0} |`),
  );
  if (r.agent.summary) out.push("", `Agent summary: ${r.agent.summary}`);
  r.scan.findings.forEach((f, i) => {
    const p = r.proofs[i]!;
    const rule = getRule(f.ruleId);
    out.push("", `## ${i + 1}. \`${f.file}:${f.line}\` ${rule.title}`, "");
    out.push("```", f.snippet, "```", "");
    out.push(`- Rule \`${rule.id}\`, shuts down ${when(rule)}. Found by ${[f.engine, ...(f.alsoFoundBy ?? [])].join(", ")} (${f.confidence} confidence).`);
    out.push(`- Source (read ${rule.source.fetched}, ${rule.source.grade}): ${rule.source.url}`, `  > ${rule.source.quote}`);
    if (rule.failure.assumedBody) out.push(`- The vendor does not publish the exact post-shutdown error body; the stub answers ${rule.failure.status} ${rule.failure.code}.`);
    out.push(`- Change: ${fixText(f)}. Verdict: **${p.verdict}**.`);
    if (rule.caveat) out.push(`- Caveat: ${rule.caveat}`);
    if (f.note) out.push(`- Note: ${f.note}`);
    const u = r.agent.unresolved.find((x) => r.scan.findings[x.finding] === f);
    if (u) out.push(`- Why it is open: ${u.reason}`);
    out.push("", ...requestBlock(p.before, "Before"), "", ...requestBlock(p.after, "After"));
  });
  if (r.withheld.length) {
    out.push("", "## Edits left out of PATCH.diff", "", "The agent changed these files, but no finding in them was proven with the change, so the edit is not shipped.");
    for (const w of r.withheld) out.push("", `\`${w.path}\` (verdicts: ${w.verdicts.join(", ")})`, "", "```diff", w.diff.trimEnd(), "```");
  }
  if (r.testProof) {
    const t = r.testProof;
    out.push("", "## Repo tests", "", `\`${t.before.argv.join(" ")}\` in two throwaway copies (new tests in both, the fix only in the second): **${t.verdict}**.`);
    for (const [label, run] of [["Without the fix", t.before], ["With the fix", t.after]] as const) {
      out.push("", `${label}: exit ${run.exitCode ?? run.signal}${run.timedOut ? " (timed out)" : ""}, ${run.durationMs} ms`, "", "```", tail(run.output), "```");
    }
  }
  const collapsed = collapseDisagreements(r.scan.disagreements);
  if (collapsed.length) {
    out.push("", "## Engine claims the registry does not back", "", "Reported, never patched.", "", "| Engine | Rule | Count | Example | Why ignored |", "|---|---|---|---|---|");
    for (const d of collapsed) out.push(`| ${d.engine} | ${cell(d.engineRule)} | ${d.count} | \`${d.example}\` | ${cell(d.reason)} |`);
  }
  if (r.scan.errors.length) out.push("", "## Engine errors", "", ...r.scan.errors.map((e) => `- ${e.engine}${e.file ? ` ${e.file}` : ""}: ${e.error}`));
  if (r.agent.trace.length) {
    out.push("", "## Agent trace", "", "| Step | Tool | OK | Result (start) |", "|---|---|---|---|");
    for (const t of r.agent.trace) out.push(`| ${t.step} | ${t.tool} | ${t.ok ? "yes" : "no"} | ${cell(t.result.slice(0, 120))} |`);
  }
  return out.join("\n") + "\n";
}
