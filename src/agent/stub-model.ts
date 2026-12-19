/**
 * A deterministic "model" for tests, CI and offline runs. It plays the same tool protocol as a real model,
 * reading only the tool results in the conversation, so the loop, the tools and the reports are exercised
 * exactly as with a real endpoint. Its policy is the conservative one:
 *   1. list_findings
 *   2. apply every suggested diff (plain swaps the registry says are enough, plus line drops)
 *   3. probe every finding
 *   4. run every configured test command once
 *   5. finish, listing every finding whose probe is not fail-pass as unresolved, with the probe's reason
 * It never writes new code. Anything that needs judgement stays unresolved for a human or a real model.
 */
import type { AssistantMessage, ChatModel, ChatRequest, ChatResponse, Message, ToolCall } from "./types.ts";

interface ListResult {
  findings: { index: number; rule: string; file: string; line: number; swap_is_enough: boolean; caveat: string | null; note: string | null; has_suggested_edit: boolean }[];
  suggested_diffs: Record<string, string>;
  test_commands: string[];
  next_offset: number | null;
}

interface ProbeResult {
  verdict: string;
  before: { status?: number; code?: string | null; skipped?: string; ruleHit?: boolean };
  after: { status?: number; code?: string | null; skipped?: string } | null;
}

function call(name: string, args: unknown, n: number): ToolCall {
  return { id: `stub_${name}_${n}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function say(calls: ToolCall[], content: string | null = null): ChatResponse {
  const message: AssistantMessage = { role: "assistant", content, tool_calls: calls };
  return { message, usage: { prompt_tokens: 0, completion_tokens: 0 } };
}

/** Tool results by the tool name of the call that produced them. */
function resultsFor(messages: readonly Message[], name: string): { args: unknown; content: string }[] {
  const calls = new Map<string, ToolCall>();
  const out: { args: unknown; content: string }[] = [];
  for (const m of messages) {
    if (m.role === "assistant") for (const c of m.tool_calls ?? []) calls.set(c.id, c);
    if (m.role === "tool") {
      const c = calls.get(m.tool_call_id);
      if (c?.function.name === name) out.push({ args: JSON.parse(c.function.arguments), content: m.content });
    }
  }
  return out;
}

function reasonFor(p: ProbeResult | undefined, f: ListResult["findings"][number]): string {
  if (!p) return "not probed";
  const b = p.before.skipped
    ? `probe skipped (${p.before.skipped})`
    : (p.before.status ?? 0) < 400 && p.before.ruleHit
      ? `original call gets ${p.before.status} but the post-shutdown contract ignores part of it`
      : `original call gets ${p.before.status}${p.before.code ? ` ${p.before.code}` : ""}`;
  switch (p.verdict) {
    case "unpatched":
      // the finding's own note (platform id, fine-tune, other API) is more specific than the rule's caveat
      return `${b}; no safe automatic edit${f.note ? `: ${f.note}` : f.caveat ? `: ${f.caveat}` : f.swap_is_enough ? "" : " (needs a code change, not an id swap)"}`;
    case "still-failing":
      return `${b}; still fails after the patch (${p.after && !p.after.skipped ? `${p.after.status} ${p.after.code ?? ""}`.trim() : "?"})`;
    case "passes-without-fix":
      return `the stub accepts the original call (${p.before.status}), so this finding is not proven to break`;
    case "text-only":
      return f.has_suggested_edit ? "text that names the model (label, example, message); updated, nothing to probe" : "text that names the model; left as is";
    case "not-probeable":
      return p.after?.skipped ?? p.before.skipped ?? "could not rebuild the request from source";
    default:
      return p.verdict;
  }
}

export class DeterministicFixer implements ChatModel {
  readonly name = "deterministic-stub";

  async complete({ messages }: ChatRequest): Promise<ChatResponse> {
    const listed = resultsFor(messages, "list_findings");
    if (!listed.length) return say([call("list_findings", {}, 0)]);
    const pages = listed.map((l) => JSON.parse(l.content) as ListResult);
    const last = pages[pages.length - 1]!;
    if (last.next_offset !== null) return say([call("list_findings", { offset: last.next_offset }, pages.length)]);
    const list: ListResult = {
      findings: pages.flatMap((p) => p.findings),
      suggested_diffs: Object.assign({}, ...pages.map((p) => p.suggested_diffs)),
      test_commands: last.test_commands,
      next_offset: null,
    };

    const patched = resultsFor(messages, "apply_patch");
    const files = Object.keys(list.suggested_diffs).sort();
    if (patched.length < files.length) {
      // one patch per file, so one bad file cannot block the others
      return say(files.map((f, i) => call("apply_patch", { diff: list.suggested_diffs[f] }, i)));
    }

    const probes = resultsFor(messages, "probe");
    if (probes.length < list.findings.length) {
      const done = new Set(probes.map((p) => (p.args as { finding: number }).finding));
      return say(list.findings.filter((f) => !done.has(f.index)).slice(0, 25).map((f) => call("probe", { finding: f.index }, f.index)));
    }

    const tests = resultsFor(messages, "run_tests");
    if (list.test_commands.length && tests.length < list.test_commands.length) {
      return say(list.test_commands.map((name, i) => call("run_tests", { name }, i)));
    }

    const byFinding = new Map<number, ProbeResult>();
    for (const p of probes) {
      try {
        byFinding.set((p.args as { finding: number }).finding, JSON.parse(p.content) as ProbeResult);
      } catch {
        /* an error string from the tool: the finding stays "not probed" */
      }
    }
    const unresolved = list.findings
      // prose that was updated is done; prose left alone and everything unproven goes to a human
      .filter((f) => {
        const v = byFinding.get(f.index)?.verdict;
        return v !== "fail-pass" && !(v === "text-only" && f.has_suggested_edit);
      })
      .map((f) => ({ finding: f.index, reason: reasonFor(byFinding.get(f.index), f) }));
    const proven = list.findings.length - unresolved.length;
    const failedPatches = patched.filter((p) => p.content.startsWith("error")).length;
    const summary =
      `Applied ${patched.length - failedPatches} of ${files.length} suggested file patches. ` +
      `${proven} of ${list.findings.length} findings proven fail-pass against the post-shutdown stub; ${unresolved.length} left for review.`;
    return say([call("finish", { summary, unresolved }, 0)]);
  }
}
