import { lstat, opendir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { RepoFile } from "./types.ts";

const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", "vendor", "third_party", ".venv", "venv", "env", "site-packages",
  "__pycache__", ".next", ".nuxt", ".svelte-kit", "coverage", "target", ".tox", ".mypy_cache", ".pytest_cache",
  ".gradle", ".idea", ".turbo", ".cache", "Pods", "DerivedData",
]);
const SKIP_FILES = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock|Pipfile\.lock|poetry\.lock|uv\.lock|Cargo\.lock|go\.sum)$|\.min\.(?:js|css)$|\.map$|\.d\.ts$/;
const TEXT_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|php|java|kt|kts|swift|cs|dart|scala|vue|svelte|astro|ya?ml|toml|json|jsonc|ini|cfg|env|properties|md|mdx|rst|txt|sh|ex|exs|lua|tf|hcl|sql|xml|html)$/i;
const MAX_BYTES = 1024 * 1024;

export interface WalkResult {
  files: RepoFile[];
  skipped: { file: string; reason: string }[];
  packageJsons: string[];
}

/** Text files of a repo, without dependencies, build output, lockfiles, bundles and anything over 1 MiB. */
export async function walkRepo(root: string): Promise<WalkResult> {
  const result: WalkResult = { files: [], skipped: [], packageJsons: [] };
  const rel = (p: string) => relative(root, p).split(sep).join("/");
  async function visit(dir: string): Promise<void> {
    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      return;
    }
    for await (const ent of handle) {
      const abs = join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) await visit(abs);
        continue;
      }
      if (!ent.isFile()) continue;
      const path = rel(abs);
      if (ent.name === "package.json") result.packageJsons.push(path);
      if (SKIP_FILES.test(path) || !(TEXT_EXT.test(ent.name) || ent.name.startsWith(".env"))) continue;
      const { size } = await lstat(abs);
      if (size > MAX_BYTES) {
        result.skipped.push({ file: path, reason: "over 1 MiB" });
        continue;
      }
      const text = await readFile(abs, "utf8");
      if (text.includes("\u0000")) {
        result.skipped.push({ file: path, reason: "binary" });
        continue;
      }
      if (/[^\n]{5000}/.test(text.slice(0, 200_000))) {
        result.skipped.push({ file: path, reason: "minified (a line over 5000 chars)" });
        continue;
      }
      result.files.push({ path, text });
    }
  }
  await visit(root);
  result.files.sort((a, b) => a.path.localeCompare(b.path));
  return result;
}
