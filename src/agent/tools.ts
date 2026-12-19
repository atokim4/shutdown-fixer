/**
 * The tools the agent may call. Every argument goes through a zod schema before anything runs; the same schema
 * is what the model sees (as JSON Schema). Tools work on a sandbox copy of the repo, never the original.
 */
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { Finding } from "../detect/types.ts";
import { walkRepo } from "../detect/walk.ts";
import { PatchError, applyEdits, createUnifiedDiff } from "../patch/diff.ts";
import { applyPatch, assertInsideReal, safePath } from "../patch/workspace.ts";
import { proveFinding, type Proof } from "../proof/probe.ts";
import { runCommand, type RunResult } from "../proof/sandbox.ts";
import { daysLeft, getRule } from "../registry/rules.ts";
import { SF_STUB, startLlmStub, startSeededSalesforceStub, type RunningLlmStub, type RunningSalesforceStub } from "../stubs/server.ts";
import type { ToolSpec } from "./types.ts";

export interface ToolContext {
  /** Sandbox copy the agent edits. */
  dir: string;
  /** Original file text by repo path, captured before the agent touched anything. */
  original: Map<string, string>;
  findings: Finding[];
  /** Named test commands the agent may run (argv, no shell). The agent picks a name, never a command line. */
  testCommands: Record<string, string[]>;
  testTimeoutMs: number;
  /** Day the stubs pretend it is. */
  asOf: string;
  today: string;
  home: string;
  stubs: { llm?: RunningLlmStub; salesforce?: RunningSalesforceStub };
  touched: Set<string>;
  testRuns: { name: string; args: string[]; result: RunResult }[];
  probes: Proof[];
  finished?: { summary: string; unresolved: { finding: number; reason: string }[] };
}

export class ToolError extends Error {}

const MAX_READ_LINES = 400;
const MAX_TOOL_OUTPUT = 60_000;
const FINDINGS_PAGE = 40;
const SAFE_ARG = /^[\w./:@=+,-]{1,200}$/;

function clip(s: string, max = MAX_TOOL_OUTPUT): string {
  return s.length <= max ? s : `${s.slice(0, max / 2)}\n... [${s.length - max} chars cut] ...\n${s.slice(-max / 2)}`;
}

async function currentText(ctx: ToolContext, path: string): Promise<string | null> {
  const full = safePath(ctx.dir, path);
  await assertInsideReal(ctx.dir, full);
  try {
    return await readFile(full, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Suggested diff for one file: the minimal edits the detectors proposed, as a unified diff. */
export function suggestedDiff(path: string, text: string, findings: readonly Finding[]): string {
  const all = findings.filter((f) => f.file === path && f.edit).map((f) => f.edit!);
  if (!all.length) return "";
  // a whole-call rewrite (Salesforce codemod) can cover an id swap from another detector: keep the first, drop overlaps
  const edits: typeof all = [];
  for (const e of [...all].sort((x, y) => x.start - y.start || y.end - x.end)) {
    const prev = edits[edits.length - 1];
    if (prev && e.start < prev.end && !(e.start === prev.start && e.end === prev.end && e.replacement === prev.replacement)) continue;
    edits.push(e);
  }
  return createUnifiedDiff(path, text, applyEdits(text, edits));
}

async function ensureSalesforceStub(ctx: ToolContext): Promise<RunningSalesforceStub> {
  ctx.stubs.salesforce ??= await startSeededSalesforceStub();
  return ctx.stubs.salesforce;
}

async function ensureLlmStub(ctx: ToolContext): Promise<RunningLlmStub> {
  ctx.stubs.llm ??= await startLlmStub({ asOf: ctx.asOf });
  return ctx.stubs.llm;
}

function stubEnv(ctx: ToolContext): Record<string, string> {
  const env: Record<string, string> = {};
  if (ctx.stubs.llm) {
    env.OPENAI_BASE_URL = ctx.stubs.llm.openaiBaseUrl;
    env.OPENAI_API_BASE = ctx.stubs.llm.openaiBaseUrl;
    env.ANTHROPIC_BASE_URL = ctx.stubs.llm.anthropicBaseUrl;
  }
  if (ctx.stubs.salesforce) {
    env.SF_LOGIN_URL = ctx.stubs.salesforce.loginUrl;
    env.SF_INSTANCE_URL = ctx.stubs.salesforce.myDomainUrl;
    env.SF_CLIENT_ID = SF_STUB.clientId;
    env.SF_CLIENT_SECRET = SF_STUB.clientSecret;
    env.SF_USERNAME = SF_STUB.username;
    env.SF_PASSWORD = SF_STUB.password;
  }
  return env;
}

interface ToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  run(args: z.infer<S>, ctx: ToolContext): Promise<string>;
}

function tool<S extends z.ZodType>(def: ToolDef<S>): ToolDef<z.ZodType> {
  return def as unknown as ToolDef<z.ZodType>;
}

const findingView = (ctx: ToolContext, i: number) => {
  const f = ctx.findings[i]!;
  const rule = getRule(f.ruleId);
  return {
    index: i,
    rule: rule.id,
    title: rule.title,
    shutdown: rule.shutdown ?? rule.dateNote ?? null,
    days_left: daysLeft(rule, ctx.today),
    file: f.file,
    line: f.line,
    match: f.match,
    snippet: f.snippet,
    confidence: f.confidence,
    replacement: rule.replacement,
    swap_is_enough: rule.swapIsEnough,
    caveat: rule.caveat ?? null,
    note: f.note ?? null,
    source: `${rule.source.url} (read ${rule.source.fetched}): ${rule.source.quote}`,
    has_suggested_edit: !!f.edit,
  };
};

export const TOOLS: ToolDef<z.ZodType>[] = [
  tool({
    name: "list_findings",
    description:
      "List what the scanner found, a page at a time: each finding's rule, shutdown date, file:line, the dated vendor source, and a suggested unified diff per file for the edits that are a plain swap. Call this first; follow next_offset until it is null.",
    schema: z.object({ offset: z.number().int().min(0).optional() }).strict(),
    async run(a, ctx) {
      const offset = a.offset ?? 0;
      const page = ctx.findings.slice(offset, offset + FINDINGS_PAGE);
      // a file's suggested diff goes with the page that holds its first finding, so each diff is sent once
      const firstPage = new Map<string, number>();
      ctx.findings.forEach((f, i) => firstPage.has(f.file) || firstPage.set(f.file, Math.floor(i / FINDINGS_PAGE)));
      const suggested: Record<string, string> = {};
      for (const file of new Set(page.map((f) => f.file))) {
        if (firstPage.get(file) !== Math.floor(offset / FINDINGS_PAGE)) continue;
        const text = ctx.original.get(file);
        if (text === undefined) continue;
        const d = suggestedDiff(file, text, ctx.findings);
        if (d) suggested[file] = d;
      }
      const next = offset + FINDINGS_PAGE < ctx.findings.length ? offset + FINDINGS_PAGE : null;
      return JSON.stringify({
        total: ctx.findings.length,
        findings: page.map((_, i) => findingView(ctx, offset + i)),
        suggested_diffs: suggested,
        next_offset: next,
        test_commands: Object.keys(ctx.testCommands),
      });
    },
  }),
  tool({
    name: "read_file",
    description: `Read a repo file with line numbers. At most ${MAX_READ_LINES} lines per call.`,
    schema: z
      .object({
        path: z.string().min(1).max(500).describe("repo-relative path"),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional(),
      })
      .strict(),
    async run(a, ctx) {
      const text = await currentText(ctx, a.path);
      if (text === null) throw new ToolError(`no such file: ${a.path}`);
      const lines = text.split("\n");
      const start = a.start_line ?? 1;
      const end = Math.min(a.end_line ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1, lines.length);
      if (start > lines.length) throw new ToolError(`${a.path} has ${lines.length} lines`);
      const width = String(end).length;
      const body = lines
        .slice(start - 1, end)
        .map((l, i) => `${String(start + i).padStart(width)}| ${l}`)
        .join("\n");
      return `${a.path} lines ${start}-${end} of ${lines.length}\n${body}`;
    },
  }),
  tool({
    name: "search",
    description: "Regex search (JavaScript syntax) over the repo's text files, skipping dependencies and build output. Returns path:line: text.",
    schema: z
      .object({
        pattern: z.string().min(1).max(200),
        path_prefix: z.string().max(300).optional().describe("only files under this repo-relative folder"),
        max_results: z.number().int().min(1).max(200).optional(),
      })
      .strict(),
    async run(a, ctx) {
      let re: RegExp;
      try {
        re = new RegExp(a.pattern);
      } catch (e) {
        throw new ToolError(`bad regex: ${(e as Error).message}`);
      }
      const max = a.max_results ?? 50;
      const { files } = await walkRepo(ctx.dir);
      const hits: string[] = [];
      for (const f of files) {
        if (a.path_prefix && !f.path.startsWith(a.path_prefix.replace(/^\.\//, ""))) continue;
        const lines = f.text.split("\n");
        for (let i = 0; i < lines.length && hits.length < max; i++) {
          const line = lines[i]!.slice(0, 400); // long minified lines are where regexes blow up
          if (re.test(line)) hits.push(`${f.path}:${i + 1}: ${line.trim()}`);
        }
        if (hits.length >= max) break;
      }
      return hits.length ? hits.join("\n") : "no matches";
    },
  }),
  tool({
    name: "apply_patch",
    description:
      "Apply a unified diff (--- a/path, +++ b/path, @@ hunks) to the working copy. Context lines must match exactly; nothing is written unless every file applies. Use it for fixes and for new test files.",
    schema: z.object({ diff: z.string().min(1).max(200_000) }).strict(),
    async run(a, ctx) {
      try {
        const changes = await applyPatch(ctx.dir, a.diff);
        for (const c of changes) {
          if (!ctx.original.has(c.path)) ctx.original.set(c.path, c.before);
          ctx.touched.add(c.path);
        }
        return JSON.stringify({ applied: changes.map((c) => ({ path: c.path, moved_lines: c.offsets })) });
      } catch (e) {
        if (e instanceof PatchError) throw new ToolError(`patch refused: ${e.message}`);
        throw e;
      }
    },
  }),
  tool({
    name: "start_stub_server",
    description:
      "Start a local server that behaves like the vendor API after the shutdowns (404 for retired models, 400 for rejected params, Salesforce password grant blocked). run_tests then gets OPENAI_BASE_URL / ANTHROPIC_BASE_URL / SF_LOGIN_URL pointing at it.",
    schema: z.object({ kind: z.enum(["llm", "salesforce"]) }).strict(),
    async run(a, ctx) {
      if (a.kind === "llm") {
        const s = await ensureLlmStub(ctx);
        return JSON.stringify({ kind: "llm", as_of: ctx.asOf, OPENAI_BASE_URL: s.openaiBaseUrl, ANTHROPIC_BASE_URL: s.anthropicBaseUrl });
      }
      await ensureSalesforceStub(ctx);
      return JSON.stringify({ kind: "salesforce", ...stubEnv(ctx) });
    },
  }),
  tool({
    name: "probe",
    description:
      "Rebuild the request at a finding's call site, send it to the post-shutdown stub for the original code and for the working copy, and report both answers. Verdict fail-pass means the fix is proven at the API contract level.",
    schema: z.object({ finding: z.number().int().min(0) }).strict(),
    async run(a, ctx) {
      const f = ctx.findings[a.finding];
      if (!f) throw new ToolError(`no finding ${a.finding} (there are ${ctx.findings.length})`);
      const before = ctx.original.get(f.file) ?? (await currentText(ctx, f.file));
      if (before === null) throw new ToolError(`file is gone: ${f.file}`);
      const now = await currentText(ctx, f.file);
      const s = await ensureLlmStub(ctx);
      const sf = getRule(f.ruleId).vendor === "salesforce" ? await ensureSalesforceStub(ctx) : undefined;
      const proof = await proveFinding({ baseUrl: s.url, requests: () => s.stub.requests, salesforce: sf }, f, before, now === before ? null : now);
      ctx.probes.push(proof);
      return JSON.stringify(proof);
    },
  }),
  tool({
    name: "run_tests",
    description:
      "Run one of the repo's configured test commands in the working copy, offline, with fake keys and the stub URLs in the environment. `args` are extra argv items such as a test file path.",
    schema: z
      .object({
        name: z.string().min(1).max(50),
        args: z.array(z.string().regex(SAFE_ARG, "plain path/flag characters only")).max(10).optional(),
      })
      .strict(),
    async run(a, ctx) {
      const argv = ctx.testCommands[a.name];
      if (!argv) throw new ToolError(`unknown test command '${a.name}'; configured: ${Object.keys(ctx.testCommands).join(", ") || "(none)"}`);
      const args = a.args ?? [];
      const result = await runCommand(ctx.dir, [...argv, ...args], { home: ctx.home, timeoutMs: ctx.testTimeoutMs, env: stubEnv(ctx) });
      ctx.testRuns.push({ name: a.name, args, result });
      const status = result.timedOut ? `timed out after ${result.durationMs} ms` : `exit ${result.exitCode}`;
      return `${status}\n${clip(result.output, 6000)}`;
    },
  }),
  tool({
    name: "finish",
    description: "End the run. List every finding you did not fix or could not prove, with the reason. A human reads this.",
    schema: z
      .object({
        summary: z.string().min(1).max(4000),
        unresolved: z.array(z.object({ finding: z.number().int().min(0), reason: z.string().min(1).max(500) }).strict()).max(500),
      })
      .strict(),
    async run(a, ctx) {
      for (const u of a.unresolved) if (!ctx.findings[u.finding]) throw new ToolError(`no finding ${u.finding}`);
      ctx.finished = { summary: a.summary, unresolved: a.unresolved };
      return "ok";
    },
  }),
];

const byName = new Map(TOOLS.map((t) => [t.name, t]));

/** JSON Schema for the model, without the draft marker and the giant safe-integer bounds zod adds. */
function cleanSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return JSON.parse(
    JSON.stringify(json, (k, v) => ((k === "minimum" || k === "maximum") && Math.abs(v as number) === Number.MAX_SAFE_INTEGER ? undefined : v)),
  );
}

export function toolSpecs(): ToolSpec[] {
  return TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: cleanSchema(t.schema) } }));
}

export interface ToolOutcome {
  ok: boolean;
  content: string;
}

/** Validate and run one call. Errors come back as text for the model, never as exceptions, except bugs. */
export async function callTool(name: string, rawArgs: string, ctx: ToolContext): Promise<ToolOutcome> {
  const t = byName.get(name);
  if (!t) return { ok: false, content: `error: unknown tool '${name}'. Tools: ${TOOLS.map((x) => x.name).join(", ")}` };
  let parsed: unknown;
  try {
    parsed = rawArgs.trim() === "" ? {} : JSON.parse(rawArgs);
  } catch {
    return { ok: false, content: `error: arguments are not valid JSON: ${rawArgs.slice(0, 200)}` };
  }
  const v = t.schema.safeParse(parsed);
  if (!v.success) {
    const issues = v.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    return { ok: false, content: `error: invalid arguments for ${name}: ${issues}` };
  }
  try {
    // JSON results are built to fit (list_findings pages); cutting them would hand the model broken JSON
    const content = await t.run(v.data, ctx);
    return { ok: true, content: content.startsWith("{") ? content : clip(content) };
  } catch (e) {
    if (e instanceof ToolError || e instanceof PatchError) return { ok: false, content: `error: ${e.message}` };
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR" || code === "EACCES") return { ok: false, content: `error: ${(e as Error).message}` };
    throw e;
  }
}

export async function closeStubs(ctx: ToolContext): Promise<void> {
  await Promise.all([ctx.stubs.llm?.close(), ctx.stubs.salesforce?.close()]);
  ctx.stubs = {};
}
