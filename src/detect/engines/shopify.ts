/** Adapter over shopify-token-codemod's analyzer (engines/shopify-token-codemod): reads of the offline token that bypass refresh. */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { analyzeApp } from "../../../engines/shopify-token-codemod/packages/codemod/src/analyze.ts";
import type { Finding } from "../types.ts";

const SHOPIFY_APP_DEP = /^@shopify\/shopify-app-(?:remix|react-router|express)$/;

/** Directories (repo-relative) whose package.json depends on a Shopify app package. */
export function shopifyAppDirs(root: string, packageJsonPaths: string[]): string[] {
  const dirs: string[] = [];
  for (const rel of packageJsonPaths) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, rel), "utf8")) as Record<string, Record<string, string> | undefined>;
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (Object.keys(deps).some((d) => SHOPIFY_APP_DEP.test(d))) dirs.push(dirname(rel));
    } catch {
      // unreadable package.json: not ours to judge
    }
  }
  return dirs;
}

export function scanWithShopify(root: string, appDirs: string[]): { findings: Finding[]; errors: { file: string; error: string }[] } {
  const findings: Finding[] = [];
  const errors: { file: string; error: string }[] = [];
  for (const dir of appDirs) {
    const abs = join(root, dir);
    if (!existsSync(abs)) continue;
    try {
      const analysis = analyzeApp(abs);
      for (const site of analysis.sites) {
        if (site.action === "skip") continue;
        const file = relative(root, join(abs, site.file)).split("\\").join("/");
        findings.push({
          ruleId: "SHOP-2027-01-01-EXPIRING-OFFLINE",
          file,
          line: site.line,
          column: 1,
          match: site.call,
          snippet: site.call,
          confidence: site.confidence,
          engine: "shopify-token-codemod",
          engineRule: site.kind,
          note: site.note,
        });
      }
      for (const problem of analysis.config.problems) {
        findings.push({
          ruleId: "SHOP-2027-01-01-EXPIRING-OFFLINE",
          file: analysis.config.file ? relative(root, join(abs, analysis.config.file)).split("\\").join("/") : `${dir}/package.json`,
          line: 1,
          column: 1,
          match: "config",
          snippet: problem,
          confidence: "medium",
          engine: "shopify-token-codemod",
          engineRule: "config",
          note: problem,
        });
      }
    } catch (e) {
      errors.push({ file: dir, error: (e as Error).message });
    }
  }
  return { findings, errors };
}
