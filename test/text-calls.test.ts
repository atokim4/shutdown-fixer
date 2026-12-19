import { describe, expect, it } from "vitest";
import { recoverTextToolCalls } from "../src/agent/text-calls.ts";

const TOOLS = ["list_findings", "probe", "finish"];
const names = (r: ReturnType<typeof recoverTextToolCalls>) => r?.calls.map((c) => [c.function.name, JSON.parse(c.function.arguments)]);

// Every string below is a reply Qwen2.5-Coder-3B/7B Q4_K_M really gave under llama.cpp b13507 (traced runs 2026-12-19),
// except where marked.
describe("recoverTextToolCalls", () => {
  it("reads a fenced JSON call", () => {
    const r = recoverTextToolCalls('```json\n{"name": "list_findings", "arguments": {"offset": 0}}\n```', TOOLS, 0);
    expect(names(r)).toEqual([["list_findings", { offset: 0 }]]);
    expect(r!.rest).toBeNull();
    expect(r!.calls[0]!.id).toBe("text_0_0");
  });

  it("reads one call per line", () => {
    const r = recoverTextToolCalls('{"name": "probe", "arguments": {"finding": 0}}\n{"name": "probe", "arguments": {"finding": 1}}', TOOLS, 3);
    expect(names(r)).toEqual([
      ["probe", { finding: 0 }],
      ["probe", { finding: 1 }],
    ]);
  });

  it("ignores a stray closing fence", () => {
    const r = recoverTextToolCalls('{"name": "finish", "arguments": {"summary": "s", "unresolved": []}}\n```', TOOLS, 5);
    expect(names(r)).toEqual([["finish", { summary: "s", unresolved: [] }]]);
  });

  it("reads Qwen's <tool_call> tags and keeps the prose (constructed)", () => {
    const r = recoverTextToolCalls('Probing now.\n<tool_call>\n{"name": "probe", "arguments": "{\\"finding\\": 2}"}\n</tool_call>', TOOLS, 1);
    expect(names(r)).toEqual([["probe", { finding: 2 }]]);
    expect(r!.rest).toBe("Probing now.");
  });

  it("leaves prose, unknown tools and malformed JSON alone (constructed)", () => {
    expect(recoverTextToolCalls("I think the repo is fine.", TOOLS, 0)).toBeNull();
    expect(recoverTextToolCalls('```json\n{"name": "rm_rf", "arguments": {}}\n```', TOOLS, 0)).toBeNull();
    expect(recoverTextToolCalls('```json\n{"name": "probe", "arguments": {"finding": 1}\n```', TOOLS, 0)).toBeNull();
    expect(recoverTextToolCalls('{"name": "probe", "arguments": [1]}', TOOLS, 0)).toBeNull();
    // a markdown re-narration of the findings is not a call
    expect(recoverTextToolCalls("### Finding 0: `ANT-2027-01-22-OPUS45`\n- **Rule**: x", TOOLS, 0)).toBeNull();
    expect(recoverTextToolCalls(null, TOOLS, 0)).toBeNull();
  });

  it("all lines must be calls for the per-line form (constructed)", () => {
    expect(recoverTextToolCalls('{"name": "probe", "arguments": {"finding": 0}}\nand then I will finish', TOOLS, 0)).toBeNull();
  });
});
