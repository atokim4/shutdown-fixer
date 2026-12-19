/**
 * Run a repo's own tests in a throwaway copy, before and after a patch.
 *
 * Isolation is best effort and stated plainly: a temp copy of the tree (the original is never written), no shell
 * (argv only), a scrubbed environment with fake API keys and the SDK base URLs pointed at the local stub, proxy
 * variables pointed at a closed port so SDKs that honour them cannot reach the internet, a process-group kill on
 * timeout, and capped output. It is not a container: code that ignores proxies can still open sockets.
 */
import { spawn } from "node:child_process";
import { cp, mkdtemp, rm, symlink, writeFile, mkdir, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { safePath } from "../patch/workspace.ts";

/** Big dependency folders are linked into the copy instead of copied. */
const LINK_DIRS = new Set(["node_modules", ".venv", "venv"]);
const SKIP_DIRS = new Set([".git"]);
const OUTPUT_CAP = 64 * 1024;

export interface RunResult {
  argv: string[];
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  /** Last OUTPUT_CAP bytes of stdout+stderr, interleaved as they arrived. */
  output: string;
}

export interface RunOptions {
  timeoutMs?: number;
  /** Extra variables on top of the scrubbed base (stub URLs, fake keys). */
  env?: Record<string, string>;
}

/** The environment a sandboxed command sees. Nothing from the caller's env leaks except PATH and locale. */
export function sandboxEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    TMPDIR: home,
    LANG: process.env.LANG ?? "C.UTF-8",
    CI: "1",
    NO_COLOR: "1",
    // SDKs and HTTP clients that honour proxies get a closed port for anything that is not local
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    http_proxy: "http://127.0.0.1:9",
    https_proxy: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    OPENAI_API_KEY: "sk-stub-not-a-real-key",
    ANTHROPIC_API_KEY: "sk-ant-stub-not-a-real-key",
    PYTHONDONTWRITEBYTECODE: "1",
    npm_config_offline: "true",
  };
  return { ...base, ...extra };
}

/** Run argv (no shell) in cwd. Never throws for a failing command; throws only when it cannot start. */
export function runCommand(cwd: string, argv: string[], opts: RunOptions & { home: string }): Promise<RunResult> {
  if (!argv.length) return Promise.reject(new Error("empty command"));
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env: sandboxEnv(opts.home, opts.env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own process group, so a timeout kills the test runner's children too
    });
    let out = "";
    let timedOut = false;
    const take = (b: Buffer) => {
      out += b.toString("utf8");
      if (out.length > OUTPUT_CAP * 2) out = out.slice(-OUTPUT_CAP);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, opts.timeoutMs ?? 120_000);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        argv,
        exitCode: code,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        output: out.length > OUTPUT_CAP ? out.slice(-OUTPUT_CAP) : out,
      });
    });
  });
}

export interface Sandbox {
  /** The copy of the repo. */
  dir: string;
  /** HOME / TMPDIR for commands run in it. */
  home: string;
  dispose(): Promise<void>;
}

/** Copy `root` into a fresh temp dir (dependency folders symlinked, .git left out). */
export async function makeSandbox(root: string): Promise<Sandbox> {
  const base = await mkdtemp(join(tmpdir(), "shutdown-fixer-"));
  const dir = join(base, "repo");
  const home = join(base, "home");
  await mkdir(home);
  await mkdir(dir);
  const entries = await readdir(root);
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const src = join(root, name);
    const dst = join(dir, name);
    if (LINK_DIRS.has(name) && (await stat(src)).isDirectory()) {
      await symlink(src, dst, "dir");
      continue;
    }
    await cp(src, dst, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (s) => !s.split("/").some((part) => part === ".git" || part === "node_modules"),
    });
  }
  return { dir, home, dispose: () => rm(base, { recursive: true, force: true }) };
}

/** Write changed files into a sandbox (paths confined to it). Deleted files are given as after === null. */
export async function writeChanges(dir: string, changes: readonly { path: string; after: string | null }[]): Promise<void> {
  for (const c of changes) {
    const full = safePath(dir, c.path);
    if (c.after === null) await rm(full, { force: true });
    else {
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, c.after);
    }
  }
}

export type TestVerdict = "fail-pass" | "pass-pass" | "fail-fail" | "pass-fail";

export interface TestProof {
  verdict: TestVerdict;
  before: RunResult;
  after: RunResult;
}

const passed = (r: RunResult) => r.exitCode === 0 && !r.timedOut;

/**
 * The repo-native half of the proof: run the same command on an untouched copy and on a patched copy.
 * `fail-pass` is the only verdict that proves a fix; the others are reported as they are.
 * `testFiles` (the new test) go into BOTH copies, so "before" means "new test, old code".
 */
export async function proveWithTests(
  root: string,
  fix: readonly { path: string; after: string | null }[],
  testFiles: readonly { path: string; after: string | null }[],
  argv: string[],
  opts: RunOptions = {},
): Promise<TestProof> {
  const a = await makeSandbox(root);
  const b = await makeSandbox(root);
  try {
    await writeChanges(a.dir, testFiles);
    await writeChanges(b.dir, [...fix, ...testFiles]);
    const [before, after] = await Promise.all([runCommand(a.dir, argv, { ...opts, home: a.home }), runCommand(b.dir, argv, { ...opts, home: b.home })]);
    const verdict: TestVerdict = `${passed(before) ? "pass" : "fail"}-${passed(after) ? "pass" : "fail"}` as TestVerdict;
    return { verdict, before, after };
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
  }
}
