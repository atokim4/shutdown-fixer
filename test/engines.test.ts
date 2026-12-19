import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { writeApp } from "../engines/shopify-token-codemod/packages/codemod/test/fixture-app.ts";
import { scanWithLlmStudio } from "../src/detect/engines/llm-studio.ts";
import { scanWithSfAuth } from "../src/detect/engines/sf-auth.ts";
import { scanWithShopify, shopifyAppDirs } from "../src/detect/engines/shopify.ts";

const POLY = join(import.meta.dirname, "fixtures/repos/polyglot");
const tmp: string[] = [];
afterAll(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("llm-migration-studio adapter", () => {
  it("maps studio model findings onto registry rules", () => {
    const r = scanWithLlmStudio({ path: "a.ts", text: `const m = "claude-opus-4-5"; const t = "tts-1";` });
    expect(r.findings.map((f) => [f.ruleId, f.engineRule])).toEqual(
      expect.arrayContaining([
        ["ANT-2027-01-22-OPUS45", "ANT-JAN22-OPUS45"],
        ["OAI-2027-01-06-TTS", "OAI-JAN06-SPEECH"],
      ]),
    );
    expect(r.findings.every((f) => f.engine === "llm-migration-studio")).toBe(true);
  });

  it("reports a disagreement instead of a finding when the studio's table is stale", () => {
    // the studio dates claude-haiku-4-5 to 2027-02-15; Anthropic's page (read 2026-12-19) lists it as Active
    const r = scanWithLlmStudio({ path: "a.py", text: `client.messages.create(model="claude-haiku-4-5", max_tokens=5)` });
    expect(r.findings.filter((f) => f.match === "claude-haiku-4-5")).toEqual([]);
    expect(r.disagreements).toHaveLength(1);
    expect(r.disagreements[0]).toMatchObject({ engine: "llm-migration-studio", line: 1 });
    expect(r.disagreements[0]!.reason).toMatch(/not retiring in the registry/);
  });

  it("maps the sampling rule and counts what it cannot map", () => {
    const r = scanWithLlmStudio({ path: "a.ts", text: `import Anthropic from "@anthropic-ai/sdk";\nawait c.messages.create({ model: "claude-opus-5-5", temperature: 0.3 });\nconst t = r.content[0].text;` });
    expect(r.findings.some((f) => f.ruleId === "ANT-SAMPLING-400")).toBe(true);
    expect(r.unmapped).toBeGreaterThanOrEqual(1);
  });

  it("ignores files it does not lex", () => {
    expect(scanWithLlmStudio({ path: "a.go", text: `m := "gpt-4o"` }).findings).toEqual([]);
  });
});

describe("sf-auth-cutover adapter", () => {
  it("finds the jsforce password login and maps it to the Feb 20 rule", async () => {
    const r = await scanWithSfAuth(POLY);
    const f = r.findings.find((x) => x.file === "sf/login.js");
    expect(f).toMatchObject({ ruleId: "SF-2027-02-20-PASSWORD-OAUTH", line: 7, engine: "sf-auth-cutover" });
    expect(f!.note).toBeTruthy();
  });
});

describe("shopify-token-codemod adapter", () => {
  const dir = mkdtempSync(join(tmpdir(), "sfx-shop-"));
  tmp.push(dir);
  writeApp(dir);

  it("finds the Shopify app by its package.json", () => {
    expect(shopifyAppDirs(dir, ["package.json"])).toEqual(["."]);
    expect(shopifyAppDirs(POLY, [])).toEqual([]);
  });

  it("reports stored-token reads that skip the refresh", () => {
    const r = scanWithShopify(dir, ["."]);
    expect(r.errors).toEqual([]);
    const files = r.findings.map((f) => f.file);
    expect(files).toEqual(expect.arrayContaining(["app/routes/apps.proxy.products.ts", "app/utils/token.server.ts"]));
    expect(r.findings.every((f) => f.ruleId === "SHOP-2027-01-01-EXPIRING-OFFLINE")).toBe(true);
  });
});
