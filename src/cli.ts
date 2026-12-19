import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { scanRepo } from "./detect/scan.ts";
import type { ScanReport } from "./detect/types.ts";
import { RULES, daysLeft, getRule } from "./registry/rules.ts";
import { startLlmStub } from "./stubs/server.ts";
import { modelFromEnv } from "./agent/client.ts";
import type { ChatModel } from "./agent/types.ts";
import { fixRepo } from "./fix.ts";
import { closeTelemetry, initTelemetry } from "./telemetry/sentry.ts";
import { renderTree, spansOf, traceTotals, startSink, type Envelope } from "./telemetry/sink.ts";
import { readFile } from "node:fs/promises";

const HELP = `shutdown-fixer: find and fix calls to APIs that shut down in Jan-Feb 2027

Usage:
  shutdown-fixer scan <repo> [--json] [--min high|medium|low] [--text-only] [--today YYYY-MM-DD]
  shutdown-fixer fix <repo> --out <dir> [--model stub|env] [--test NAME=CMD ...] [--proof NAME] [--as-of YYYY-MM-DD]
                 [--min high|medium|low] [--max-steps N] [--text-only]
      Works on a temp copy; the repo itself is never written. Writes PATCH.diff, PR_BODY.md, REVIEW.md, proof.json.
      --model env reads SHUTDOWN_FIXER_BASE_URL (default Nebius Token Factory), SHUTDOWN_FIXER_API_KEY / NEBIUS_API_KEY
      and SHUTDOWN_FIXER_MODEL. --test takes a command split on spaces, run without a shell.
      With SENTRY_DSN set, the run is sent to Sentry as an agent trace (invoke_agent > chat / execute_tool spans with
      token usage). SHUTDOWN_FIXER_TRACE_CONTENT=0 keeps prompts and tool payloads out of the spans.
  shutdown-fixer trace-sink [--port N] [--out traces.jsonl]
      A local envelope sink: SENTRY_DSN=http://public@127.0.0.1:N/1 sends the traces here instead of sentry.io.
  shutdown-fixer trace-view [--totals] <traces.jsonl>
      Print the span tree of a captured run.
  shutdown-fixer rules [--json]
  shutdown-fixer stub [--port N] [--as-of YYYY-MM-DD]

Exit codes: fix returns 0 when every finding is proven fail-pass, 1 when some are left open.
scan returns 1 when it finds anything at or above --min (default medium), 0 when clean, 2 on bad usage.`;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function formatReport(report: ScanReport, day: string): string {
  if (!report.findings.length) return `No shutdown findings in ${report.filesScanned} files.`;
  const lines: string[] = [];
  const byRule = new Map<string, typeof report.findings>();
  for (const f of report.findings) byRule.set(f.ruleId, [...(byRule.get(f.ruleId) ?? []), f]);
  const order = [...byRule.keys()].sort((a, b) => (getRule(a).shutdown ?? "9999").localeCompare(getRule(b).shutdown ?? "9999"));
  for (const id of order) {
    const rule = getRule(id);
    const left = daysLeft(rule, day);
    const when = left === null ? rule.dateNote : left < 0 ? `shut down ${-left}d ago (${rule.shutdown})` : `${left}d left (${rule.shutdown})`;
    lines.push(`${rule.id}  ${rule.title}  [${when}]`);
    for (const f of byRule.get(id)!) {
      const fix = f.edit ? `  -> ${f.edit.replacement === "" ? "(drop line)" : f.edit.replacement}` : "";
      const also = f.alsoFoundBy?.length ? `  +${f.alsoFoundBy.join(",")}` : "";
      lines.push(`  ${f.file}:${f.line}:${f.column}  ${f.confidence.padEnd(6)} ${f.match}${fix}${also}`);
    }
  }
  lines.push("", `${report.findings.length} findings in ${report.filesScanned} files.`);
  for (const d of report.disagreements) lines.push(`engine disagreement: ${d.engine} ${d.engineRule} at ${d.file}:${d.line}: ${d.reason}`);
  for (const e of report.errors) lines.push(`engine error: ${e.engine}${e.file ? ` ${e.file}` : ""}: ${e.error}`);
  return lines.join("\n");
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "scan") {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { json: { type: "boolean" }, min: { type: "string" }, "text-only": { type: "boolean" }, today: { type: "string" } },
      });
      const min = (values.min ?? "medium") as "high" | "medium" | "low";
      if (!["high", "medium", "low"].includes(min) || positionals.length !== 1) {
        console.error(HELP);
        return 2;
      }
      const report = await scanRepo(resolve(positionals[0]!), { minConfidence: min, textOnly: values["text-only"] ?? false });
      console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report, values.today ?? today()));
      return report.findings.length ? 1 : 0;
    }
    if (cmd === "fix") {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          out: { type: "string" },
          model: { type: "string" },
          test: { type: "string", multiple: true },
          proof: { type: "string" },
          "as-of": { type: "string" },
          min: { type: "string" },
          "max-steps": { type: "string" },
          "text-only": { type: "boolean" },
          today: { type: "string" },
        },
      });
      const min = (values.min ?? "medium") as "high" | "medium" | "low";
      if (positionals.length !== 1 || !values.out || !["high", "medium", "low"].includes(min)) {
        console.error(HELP);
        return 2;
      }
      const testCommands: Record<string, string[]> = {};
      for (const t of values.test ?? []) {
        const eq = t.indexOf("=");
        const argv = t.slice(eq + 1).trim().split(/\s+/).filter(Boolean);
        if (eq < 1 || !argv.length) throw new Error(`--test wants NAME=COMMAND, got '${t}'`);
        testCommands[t.slice(0, eq)] = argv;
      }
      const kind = values.model ?? "stub";
      if (kind !== "stub" && kind !== "env") throw new Error("--model is stub or env");
      const model: ChatModel | undefined = kind === "env" ? modelFromEnv() : undefined;
      const maxSteps = values["max-steps"] ? Number(values["max-steps"]) : undefined;
      if (maxSteps !== undefined && !(Number.isInteger(maxSteps) && maxSteps > 0)) throw new Error("--max-steps must be a positive integer");
      const traced = initTelemetry();
      if (traced) console.error("tracing to Sentry (SENTRY_DSN is set)");
      const r = await fixRepo(resolve(positionals[0]!), {
        ...(model ? { model } : {}),
        testCommands,
        ...(values.proof ? { proofCommand: values.proof } : {}),
        ...(values["as-of"] ? { asOf: values["as-of"] } : {}),
        today: values.today ?? today(),
        minConfidence: min,
        textOnly: values["text-only"] ?? false,
        ...(maxSteps ? { budget: { maxSteps, maxToolCalls: maxSteps * 6, maxTokens: 400_000 } } : {}),
        outDir: resolve(values.out),
      }).finally(() => closeTelemetry());
      const proven = r.proofs.filter((p) => p.verdict === "fail-pass").length;
      const text = r.proofs.filter((p, i) => p.verdict === "text-only" && r.scan.findings[i]!.edit).length;
      const open = r.scan.findings.length - proven - text;
      console.log(`${r.scan.findings.length} findings, ${r.changes.length} files changed, ${proven} proven fail-pass, ${text} text-only updates, ${open} open.`);
      if (r.testProof) console.log(`repo tests: ${r.testProof.verdict}`);
      console.log(`wrote ${resolve(values.out)}/{PATCH.diff,PR_BODY.md,REVIEW.md,proof.json}`);
      return open === 0 ? 0 : 1;
    }
    if (cmd === "trace-sink") {
      const { values } = parseArgs({ args: rest, options: { port: { type: "string" }, out: { type: "string" } } });
      const sink = await startSink({ port: Number(values.port ?? 0), ...(values.out ? { out: resolve(values.out) } : {}) });
      console.log(`trace sink listening\n  SENTRY_DSN=${sink.dsn}${values.out ? `\n  writing ${resolve(values.out)}` : ""}`);
      await new Promise<void>((done) => process.once("SIGINT", () => void sink.close().then(done)));
      return 0;
    }
    if (cmd === "trace-view") {
      const totals = rest.includes("--totals");
      const files = rest.filter((a) => a !== "--totals");
      if (files.length !== 1) {
        console.error(HELP);
        return 2;
      }
      const envs = (await readFile(resolve(files[0]!), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Envelope);
      console.log(totals ? JSON.stringify(traceTotals(spansOf(envs))) : renderTree(spansOf(envs)));
      return 0;
    }
    if (cmd === "rules") {
      const json = rest.includes("--json");
      if (json) console.log(JSON.stringify(RULES, null, 2));
      else for (const r of RULES) console.log(`${(r.shutdown ?? r.dateNote ?? "").padEnd(12)} ${r.id.padEnd(36)} ${r.source.url} (read ${r.source.fetched})`);
      return 0;
    }
    if (cmd === "stub") {
      const { values } = parseArgs({ args: rest, options: { port: { type: "string" }, "as-of": { type: "string" } } });
      const s = await startLlmStub({ asOf: values["as-of"] ?? "2027-03-01" }, Number(values.port ?? 0));
      console.log(`post-shutdown stub on ${s.url} (as of ${s.stub.asOf})\n  OPENAI_BASE_URL=${s.openaiBaseUrl}\n  ANTHROPIC_BASE_URL=${s.anthropicBaseUrl}`);
      await new Promise<void>((done) => process.once("SIGINT", () => void s.close().then(done)));
      return 0;
    }
    console.error(HELP);
    return cmd === undefined || cmd === "--help" || cmd === "-h" ? 0 : 2;
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 2;
  }
}
