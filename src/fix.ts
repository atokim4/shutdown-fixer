/**
 * The whole pipeline for one repo: scan -> sandbox copy -> agent loop (patches + probes + tests) ->
 * independent re-proof of every finding -> optional repo-native fail-without/pass-with run -> report.
 * The original repo is only read. Output goes to `outDir` (PATCH.diff, PR_BODY.md, REVIEW.md, proof.json).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DeterministicFixer } from "./agent/stub-model.ts";
import { DEFAULT_BUDGET, runAgent, type AgentRun, type Budget } from "./agent/loop.ts";
import { closeStubs, type ToolContext } from "./agent/tools.ts";
import type { ChatModel } from "./agent/types.ts";
import { scanRepo, type ScanOptions } from "./detect/scan.ts";
import { TEST_PATH } from "./detect/own.ts";
import type { ScanReport } from "./detect/types.ts";
import { diffOf } from "./patch/workspace.ts";
import { proveFinding, type Proof } from "./proof/probe.ts";
import { makeSandbox, proveWithTests, type TestProof } from "./proof/sandbox.ts";
import { prBody, reviewMd } from "./report/render.ts";
import { startLlmStub, startSeededSalesforceStub } from "./stubs/server.ts";
import { getRule } from "./registry/rules.ts";
import { traceFix, traceStage } from "./telemetry/sentry.ts";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";

export interface FixOptions {
  model?: ChatModel;
  /** Named argv test commands, e.g. { unit: ["npx", "vitest", "run"] }. */
  testCommands?: Record<string, string[]>;
  /** Which test command proves the fix (fail on original + new test, pass with fix). Default: the first one. */
  proofCommand?: string;
  testTimeoutMs?: number;
  asOf?: string;
  today?: string;
  minConfidence?: ScanOptions["minConfidence"];
  textOnly?: boolean;
  budget?: Budget;
  outDir?: string;
  /** gen_ai.conversation.id for the traces; a fresh UUID per run by default. */
  conversationId?: string;
}

export interface ChangedFile {
  path: string;
  before: string;
  after: string;
  isTest: boolean;
}

/** An edit the model made that is not in PATCH.diff because no finding in its file was proven with it. */
export interface WithheldChange {
  path: string;
  verdicts: Proof["verdict"][];
  diff: string;
}

export interface FixResult {
  scan: ScanReport;
  agent: AgentRun & { model: string; summary: string | null; unresolved: { finding: number; reason: string }[] };
  /** The changes that ship in PATCH.diff. */
  changes: ChangedFile[];
  withheld: WithheldChange[];
  diff: string;
  proofs: Proof[];
  testProof: TestProof | null;
  asOf: string;
  today: string;
}

const iso = () => new Date().toISOString().slice(0, 10);

export async function fixRepo(repo: string, opts: FixOptions = {}): Promise<FixResult> {
  const root = resolve(repo);
  return traceFix(basename(root), opts.conversationId ?? randomUUID(), () => fixTraced(root, opts));
}

async function fixTraced(root: string, opts: FixOptions): Promise<FixResult> {
  const today = opts.today ?? iso();
  const asOf = opts.asOf ?? "2027-03-01";
  const scan = await traceStage("shutdown_fixer.scan", "scan", {}, () =>
    scanRepo(root, { minConfidence: opts.minConfidence ?? "medium", textOnly: opts.textOnly ?? false }),
  );
  const box = await makeSandbox(root);
  const original = new Map<string, string>();
  for (const f of new Set(scan.findings.map((x) => x.file))) original.set(f, await readFile(join(root, f), "utf8"));
  const ctx: ToolContext = {
    dir: box.dir,
    original,
    findings: scan.findings,
    testCommands: opts.testCommands ?? {},
    testTimeoutMs: opts.testTimeoutMs ?? 180_000,
    asOf,
    today,
    home: box.home,
    stubs: {},
    touched: new Set(),
    testRuns: [],
    probes: [],
  };
  const model = opts.model ?? new DeterministicFixer();
  let run: AgentRun;
  const changes: ChangedFile[] = [];
  try {
    run = scan.findings.length
      ? await runAgent(model, ctx, opts.budget ?? DEFAULT_BUDGET)
      : { stop: "finished", steps: 0, toolCalls: 0, brokenToolCalls: 0, repeatedToolCalls: 0, usage: { prompt_tokens: 0, completion_tokens: 0 }, trace: [], messages: [] };
    for (const path of [...ctx.touched].sort()) {
      const before = ctx.original.get(path) ?? "";
      let after = "";
      try {
        after = await readFile(join(box.dir, path), "utf8");
      } catch {
        /* deleted */
      }
      if (before !== after) changes.push({ path, before, after, isTest: TEST_PATH.test(path) });
    }
  } finally {
    await closeStubs(ctx);
    await box.dispose();
  }

  // Re-prove every finding ourselves on a fresh stub: the agent's own probe calls are not trusted for the report.
  const stub = await startLlmStub({ asOf });
  const proofs: Proof[] = [];
  const withheld: WithheldChange[] = [];
  let testProof: TestProof | null = null;
  let sf: Awaited<ReturnType<typeof startSeededSalesforceStub>> | undefined;
  await traceStage("shutdown_fixer.reprove", "re-prove findings", { "shutdown_fixer.findings": scan.findings.length }, async () => {
    try {
      if (scan.findings.some((f) => getRule(f.ruleId).vendor === "salesforce")) sf = await startSeededSalesforceStub();
      const afterOf = new Map(changes.map((c) => [c.path, c.after]));
      for (const f of scan.findings) {
        const before = original.get(f.file) ?? (await readFile(join(root, f.file), "utf8"));
        proofs.push(await proveFinding({ baseUrl: stub.url, requests: () => stub.stub.requests, salesforce: sf }, f, before, afterOf.get(f.file) ?? null));
      }
      withheld.push(...withholdUnproven(changes, scan.findings, proofs));
      const proofName = opts.proofCommand ?? Object.keys(ctx.testCommands)[0];
      const fix = changes.filter((c) => !c.isTest);
      if (proofName && fix.length) {
        const argv = ctx.testCommands[proofName];
        if (!argv) throw new Error(`proof command '${proofName}' is not configured`);
        const tests = changes.filter((c) => c.isTest).map((c) => ({ path: c.path, after: c.after }));
        const env = { OPENAI_BASE_URL: stub.openaiBaseUrl, OPENAI_API_BASE: stub.openaiBaseUrl, ANTHROPIC_BASE_URL: stub.anthropicBaseUrl };
        testProof = await proveWithTests(root, fix.map((c) => ({ path: c.path, after: c.after })), tests, argv, { timeoutMs: ctx.testTimeoutMs, env });
      }
    } finally {
      await Promise.all([stub.close(), sf?.close()]);
    }
  });

  const result: FixResult = {
    scan,
    agent: { ...run, model: model.name, summary: ctx.finished?.summary ?? null, unresolved: ctx.finished?.unresolved ?? [] },
    changes,
    withheld,
    diff: diffOf(changes),
    proofs,
    testProof,
    asOf,
    today,
  };
  if (opts.outDir) await writeOutputs(result, opts.outDir);
  return result;
}

const PROVEN = new Set<Proof["verdict"]>(["fail-pass", "text-only"]);

/**
 * Remove from `changes` (in place) every edited file that has findings but none of them proven with the edit, and
 * return what was removed. A traced Qwen3-4B run wrote `temperature=None` into manager.py; the re-proof said
 * still-failing, the PR body said nothing was changed, and PATCH.diff still carried the edit.
 */
export function withholdUnproven(changes: ChangedFile[], findings: readonly { file: string }[], proofs: readonly Proof[]): WithheldChange[] {
  const out: WithheldChange[] = [];
  for (let i = changes.length - 1; i >= 0; i--) {
    const c = changes[i]!;
    const verdicts = findings.flatMap((f, j) => (f.file === c.path ? [proofs[j]!.verdict] : []));
    if (!verdicts.length || verdicts.some((v) => PROVEN.has(v))) continue;
    changes.splice(i, 1);
    out.unshift({ path: c.path, verdicts, diff: diffOf([c]) });
  }
  return out;
}

export async function writeOutputs(r: FixResult, outDir: string): Promise<string[]> {
  await mkdir(outDir, { recursive: true });
  const files: [string, string][] = [
    ["PATCH.diff", r.diff],
    ["PR_BODY.md", prBody(r)],
    ["REVIEW.md", reviewMd(r)],
    [
      "proof.json",
      JSON.stringify(
        {
          asOf: r.asOf,
          today: r.today,
          model: r.agent.model,
          stop: r.agent.stop,
          ...(r.agent.modelError ? { modelError: r.agent.modelError } : {}),
          proofs: r.proofs,
          testProof: r.testProof && { verdict: r.testProof.verdict, before: { ...r.testProof.before, output: undefined }, after: { ...r.testProof.after, output: undefined } },
          unresolved: r.agent.unresolved,
          withheld: r.withheld.map(({ path, verdicts }) => ({ path, verdicts })),
        },
        null,
        2,
      ),
    ],
  ];
  for (const [name, body] of files) await writeFile(join(outDir, name), body);
  return files.map(([n]) => join(outDir, n));
}
