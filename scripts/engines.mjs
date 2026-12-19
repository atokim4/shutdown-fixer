#!/usr/bin/env node
// Fetch the pinned engine repos into engines/<name>. Idempotent; refuses a checkout whose HEAD drifted.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(join(root, "engines.lock.json"), "utf8"));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const check = process.argv.includes("--check");

mkdirSync(join(root, "engines"), { recursive: true });
let bad = 0;
for (const [name, { repo, commit }] of Object.entries(lock.engines)) {
  const dir = join(root, "engines", name);
  if (existsSync(join(dir, ".git"))) {
    const head = git(dir, "rev-parse", "HEAD");
    if (head === commit) {
      console.log(`ok    ${name} ${commit.slice(0, 10)}`);
      continue;
    }
    if (check) {
      console.error(`DRIFT ${name}: HEAD ${head.slice(0, 10)} != lock ${commit.slice(0, 10)}`);
      bad++;
      continue;
    }
    rmSync(dir, { recursive: true, force: true });
  } else if (check) {
    console.error(`MISSING ${name} (run: node scripts/engines.mjs)`);
    bad++;
    continue;
  }
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "remote", "add", "origin", repo);
  git(dir, "fetch", "-q", "--depth", "1", "origin", commit);
  git(dir, "checkout", "-q", "FETCH_HEAD");
  const head = git(dir, "rev-parse", "HEAD");
  if (head !== commit) throw new Error(`${name}: fetched ${head}, expected ${commit}`);
  console.log(`fetch ${name} ${commit.slice(0, 10)}`);
}
process.exit(bad ? 1 : 0);
