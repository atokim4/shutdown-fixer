/**
 * Adapter over sf-auth-cutover (engines/sf-auth-cutover): its detector (JS/TS via ts-morph, Python via its ast
 * helper) finds the logins, and its own codemod writes the client credentials patch. The codemod's whole-file
 * result becomes one minimal edit on the first finding of that file; its recipe lines become the findings' notes.
 */
import { scanPath, type Finding as SfFinding } from "../../../engines/sf-auth-cutover/src/detector/index.ts";
import { planFixes } from "../../../engines/sf-auth-cutover/src/fix/index.ts";
import type { Edit, Finding } from "../types.ts";

const RULE_FOR_FLOW: Partial<Record<SfFinding["flow"], string>> = {
  "oauth-password": "SF-2027-02-20-PASSWORD-OAUTH",
  "username-password": "SF-2027-02-20-PASSWORD-OAUTH",
  "soap-login": "SF-SUMMER27-SOAP-LOGIN",
};

/** The smallest single edit that turns `before` into `after` (common prefix and suffix kept). */
export function minimalEdit(before: string, after: string): Edit | null {
  if (before === after) return null;
  let start = 0;
  const max = Math.min(before.length, after.length);
  while (start < max && before[start] === after[start]) start++;
  let tail = 0;
  while (tail < max - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { start, end: before.length - tail, replacement: after.slice(start, after.length - tail) };
}

export async function scanWithSfAuth(root: string): Promise<{ findings: Finding[]; errors: { file: string; error: string }[] }> {
  const res = await scanPath(root, { includeLow: false });
  const findings: Finding[] = [];
  for (const f of res.findings) {
    const ruleId = RULE_FOR_FLOW[f.flow];
    if (!ruleId) continue; // client-credentials / jwt-bearer are the good flows; config hints stay out of patches
    findings.push({
      ruleId,
      file: f.file,
      line: f.line,
      column: f.column,
      match: f.snippet.trim().slice(0, 120),
      snippet: f.snippet.trim(),
      confidence: f.confidence,
      engine: "sf-auth-cutover",
      engineRule: f.rule,
      note: f.message,
    });
  }
  let planError: { file: string; error: string } | null = null;
  try {
    const plan = await planFixes(res);
    for (const r of plan.recipes) {
      const f = findings.find((x) => x.file === r.file && x.line === r.line);
      if (f) f.note = r.text;
    }
    // The codemod reports success as "patched ..." recipes and a give-up as a plain recipe. At the pinned SHA it can
    // give up on a jsforce login after it already rewrote the call (oauth2 options built elsewhere), which leaves a
    // half patch, so a file with any give-up gets no edit at all.
    const gaveUp = new Set(plan.recipes.filter((r) => !r.text.startsWith("patched")).map((r) => r.file));
    for (const p of plan.patches) {
      if (gaveUp.has(p.file)) continue;
      const edit = minimalEdit(p.before, p.after);
      const first = findings.find((x) => x.file === p.file);
      if (edit && first) first.edit = edit;
    }
  } catch (e) {
    // a codemod failure only costs the patch; the findings still stand
    planError = { file: "(sf-auth-cutover fix)", error: (e as Error).message };
  }
  // size/minified skips are the same files our own walker skips; they are not failures
  const errors = res.errors.filter((e) => !e.error.startsWith("skipped:"));
  return { findings, errors: planError ? [...errors, planError] : errors };
}
