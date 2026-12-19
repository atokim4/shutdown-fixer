/**
 * Tool calls a model wrote as text. Qwen2.5-Coder under llama.cpp answers a tools request with
 *   ```json\n{"name": "list_findings", "arguments": {"offset": 0}}\n```
 * in `content` and an empty `tool_calls`, so the loop saw "no tool call" and gave up after one nudge (seen in the
 * traces: every chat span finish_reason "stop", tool_calls 0, invoke_agent stop no-tool-call).
 *
 * This recovers such calls, strictly: a candidate counts only when it parses as JSON, names a tool from the
 * request, and its arguments are an object. Anything else stays text. Accepted shapes, in this order:
 *   <tool_call>{...}</tool_call>   (Qwen's own template tag)
 *   ```json / ``` fenced blocks holding an object or an array of objects
 *   the whole content being one object or array, or one call object per line
 */
import type { ToolCall } from "./types.ts";

interface Candidate {
  name?: unknown;
  arguments?: unknown;
  parameters?: unknown;
}

function asCalls(value: unknown, known: ReadonlySet<string>): { name: string; args: Record<string, unknown> }[] | null {
  const list = Array.isArray(value) ? value : [value];
  if (!list.length) return null;
  const out: { name: string; args: Record<string, unknown> }[] = [];
  for (const v of list) {
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const c = v as Candidate;
    if (typeof c.name !== "string" || !known.has(c.name)) return null;
    let args = c.arguments ?? c.parameters ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        return null;
      }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) return null;
    out.push({ name: c.name, args: args as Record<string, unknown> });
  }
  return out;
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export interface RecoveredCalls {
  calls: ToolCall[];
  /** The content with the recovered call text removed; null when nothing else was said. */
  rest: string | null;
}

export function recoverTextToolCalls(content: string | null | undefined, knownTools: Iterable<string>, step: number): RecoveredCalls | null {
  if (!content) return null;
  const known = new Set(knownTools);
  const found: { name: string; args: Record<string, unknown> }[] = [];
  let rest = content;
  const patterns = [/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g, /```(?:json|JSON)?[ \t]*\n([\s\S]*?)\n?```/g];
  for (const re of patterns) {
    rest = rest.replace(re, (whole, body: string) => {
      const calls = asCalls(tryParse(body.trim()), known);
      if (!calls) return whole;
      found.push(...calls);
      return "";
    });
  }
  if (!found.length) {
    // the whole content as one object/array, or one call per line (seen: two probe calls on two lines)
    let calls = asCalls(tryParse(content.trim().replace(/^```\w*\s*|\s*```$/g, "")), known);
    if (!calls) {
      // a lone ``` line left over from a half-written fence is not content (seen: `{"name": "finish", ...}\n````)
      const lines = content.split("\n").map((l) => l.trim()).filter((l) => l && !/^```\w*$/.test(l));
      const perLine = lines.map((l) => asCalls(tryParse(l), known));
      calls = lines.length > 1 && perLine.every(Boolean) ? perLine.flatMap((c) => c!) : null;
    }
    if (!calls) return null;
    found.push(...calls);
    rest = "";
  }
  if (!found.length) return null;
  const trimmed = rest.trim();
  return {
    calls: found.map((c, i) => ({ id: `text_${step}_${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })),
    rest: trimmed ? trimmed : null,
  };
}
