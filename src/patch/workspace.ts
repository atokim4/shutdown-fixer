/**
 * Apply a multi-file diff to a directory, all or nothing: every file is patched in memory first,
 * and nothing is written unless all of them apply. Paths are confined to the root.
 */
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { PatchError, applyFilePatch, createUnifiedDiff, parseUnifiedDiff } from "./diff.ts";

/** Resolve a repo-relative path and refuse anything that escapes the root (.., absolute, .git internals). */
export function safePath(root: string, rel: string): string {
  if (!rel || isAbsolute(rel) || rel.includes("\0")) throw new PatchError(`path not allowed: ${JSON.stringify(rel)}`);
  const full = resolve(root, rel);
  const r = relative(root, full);
  if (r === "" || r.startsWith("..") || isAbsolute(r)) throw new PatchError(`path escapes the repo: ${rel}`);
  const parts = r.split(sep);
  if (parts.includes(".git")) throw new PatchError(`path inside .git: ${rel}`);
  // dependency folders may be symlinks to the real repo's (see proof/sandbox.ts): never write through them
  if (parts.some((p) => p === "node_modules" || p === ".venv" || p === "venv")) throw new PatchError(`path inside a dependency folder: ${rel}`);
  return full;
}

export interface FileChange {
  path: string;
  before: string;
  after: string;
  /** Lines the hunks moved from where the diff said they were. */
  offsets: number[];
}

async function readOrEmpty(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Dry run: what the diff would do. Throws PatchError on the first file that does not apply. */
export async function planPatch(root: string, diff: string): Promise<FileChange[]> {
  const files = parseUnifiedDiff(diff);
  const changes: FileChange[] = [];
  const seen = new Set<string>();
  for (const fp of files) {
    const rel = (fp.newPath ?? fp.oldPath)!;
    if (fp.oldPath && fp.newPath && fp.oldPath !== fp.newPath) throw new PatchError("renames are not supported", rel);
    if (seen.has(rel)) throw new PatchError("file appears twice in the diff", rel);
    seen.add(rel);
    const full = safePath(root, rel);
    const current = await readOrEmpty(full);
    if (fp.oldPath !== null && current === null) throw new PatchError("file does not exist", rel);
    if (fp.oldPath === null && current !== null) throw new PatchError("patch creates a file that already exists", rel);
    const { text, offsets } = applyFilePatch(current ?? "", fp);
    changes.push({ path: rel, before: current ?? "", after: fp.newPath === null ? "" : text, offsets });
  }
  return changes;
}

/** Refuse to write through a symlink that points outside the root (repos can ship symlinks). */
export async function assertInsideReal(root: string, full: string): Promise<void> {
  const realRoot = await realpath(root);
  let probe = full;
  for (;;) {
    try {
      const real = await realpath(probe);
      const r = relative(realRoot, real);
      if (r.startsWith("..") || isAbsolute(r)) throw new PatchError(`path resolves outside the repo through a symlink: ${relative(root, full)}`);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      const up = dirname(probe);
      if (up === probe) return;
      probe = up;
    }
  }
}

/** Apply for real. Returns the changes, written only after every file applied cleanly in memory. */
export async function applyPatch(root: string, diff: string): Promise<FileChange[]> {
  const changes = await planPatch(root, diff);
  for (const c of changes) await assertInsideReal(root, safePath(root, c.path));
  for (const c of changes) {
    const full = safePath(root, c.path);
    const deleted = parseUnifiedDiff(diff).some((f) => f.newPath === null && f.oldPath === c.path);
    if (deleted) await rm(full);
    else {
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, c.after);
    }
  }
  return changes;
}

/** One diff for a set of changes, in path order. */
export function diffOf(changes: readonly Pick<FileChange, "path" | "before" | "after">[]): string {
  return [...changes]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((c) => createUnifiedDiff(c.path, c.before, c.after))
    .join("");
}
