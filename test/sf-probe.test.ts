import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { suggestedDiff } from "../src/agent/tools.ts";
import { minimalEdit, scanWithSfAuth } from "../src/detect/engines/sf-auth.ts";
import type { Finding } from "../src/detect/types.ts";
import { applyEdits } from "../src/patch/diff.ts";
import { proveFinding, sendProbe, type ProbeOutcome, type ProbeTarget } from "../src/proof/probe.ts";
import { buildSfProbe, clientCredentialsRequest, hostFor, passwordRequest, soapLoginRequest } from "../src/proof/sf.ts";
import { startLlmStub, startSeededSalesforceStub, type RunningLlmStub, type RunningSalesforceStub } from "../src/stubs/server.ts";

const JSFORCE = `const jsforce = require("jsforce");

async function connect() {
  const conn = new jsforce.Connection({
    oauth2: { clientId: process.env.SF_CLIENT_ID, clientSecret: process.env.SF_CLIENT_SECRET, loginUrl: "https://login.salesforce.com" },
  });
  await conn.login(process.env.SF_USER, process.env.SF_PASS + process.env.SF_TOKEN);
  return conn;
}
`;

// the engine's grant patch keeps the URL it found: the probe must notice that login.salesforce.com refuses it
const PY_GRANT = `import requests

def token(cid, cs, u, p):
    return requests.post("https://login.salesforce.com/services/oauth2/token", data={
        "grant_type": "password",
        "client_id": cid,
        "client_secret": cs,
        "username": u,
        "password": p,
    })
`;

const PY_GRANT_MY_DOMAIN = PY_GRANT.replace("https://login.salesforce.com", "https://acme.my.salesforce.com");

const PY_SOAP = `from simple_salesforce import Salesforce

sf = Salesforce(username=u, password=p, security_token=t)
`;

let llm: RunningLlmStub;
let sf: RunningSalesforceStub;
let target: ProbeTarget;
let dir: string;

beforeAll(async () => {
  [llm, sf] = await Promise.all([startLlmStub({ asOf: "2027-03-01" }), startSeededSalesforceStub()]);
  target = { baseUrl: llm.url, requests: () => llm.stub.requests, salesforce: sf };
  dir = await mkdtemp(join(tmpdir(), "sf-probe-test-"));
});
afterAll(async () => {
  await Promise.all([llm.close(), sf.close()]);
  await rm(dir, { recursive: true, force: true });
});

/** Scan one file with the sf-auth adapter and return its findings and the patched text. */
async function scanOne(name: string, text: string): Promise<{ findings: Finding[]; after: string }> {
  const root = await mkdtemp(join(dir, "repo-"));
  await mkdir(dirname(join(root, name)), { recursive: true });
  await writeFile(join(root, name), text);
  const { findings } = await scanWithSfAuth(root);
  const edits = findings.filter((f) => f.edit).map((f) => f.edit!);
  return { findings, after: edits.length ? applyEdits(text, edits) : text };
}

describe("minimalEdit", () => {
  it("keeps the common prefix and suffix", () => {
    expect(minimalEdit("abcXYZdef", "abc12def")).toEqual({ start: 3, end: 6, replacement: "12" });
  });
  it("returns null for no change", () => {
    expect(minimalEdit("same", "same")).toBeNull();
  });
  it("handles pure insertions and deletions", () => {
    const ins = minimalEdit("ab", "aXb")!;
    expect(applyEdits("ab", [ins])).toBe("aXb");
    const del = minimalEdit("aXXb", "ab")!;
    expect(applyEdits("aXXb", [del])).toBe("ab");
  });
  it("round-trips when the change is at the start or the end", () => {
    for (const [a, b] of [["xabc", "abc"], ["abc", "abcx"], ["", "new"], ["old", ""]] as const) {
      expect(applyEdits(a, [minimalEdit(a, b)!])).toBe(b);
    }
  });
});

describe("hostFor", () => {
  it("sends calls near a generic login URL to the login host", () => {
    expect(hostFor(JSFORCE, 7)).toBe("sf-login");
    expect(hostFor(`url = "https://test.salesforce.com/services/oauth2/token"`, 1)).toBe("sf-login");
  });
  it("defaults to My Domain", () => {
    expect(hostFor(`conn.authorize({ grant_type: 'client_credentials' })`, 1)).toBe("sf-my-domain");
  });
});

describe("sf-auth adapter", () => {
  it("attaches the engine's codemod as one edit on the file's first finding", async () => {
    const { findings, after } = await scanOne("sf/login.js", JSFORCE);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ ruleId: "SF-2027-02-20-PASSWORD-OAUTH", engine: "sf-auth-cutover", line: 7 });
    expect(findings[0]!.edit).toBeDefined();
    expect(after).toContain("conn.authorize({ grant_type: 'client_credentials' })");
    expect(after).toContain("loginUrl: process.env.SF_MY_DOMAIN_URL");
    expect(after).not.toContain("conn.login(");
  });

  it("puts the codemod's recipe on the finding as its note", async () => {
    const { findings } = await scanOne("auth.py", PY_GRANT);
    expect(findings[0]!.note).toMatch(/My Domain host, not login\.salesforce\.com/);
  });

  it("leaves a finding without an edit when the codemod cannot rewrite it", async () => {
    // oauth2 options built elsewhere: the codemod writes a recipe, not a patch
    const text = JSFORCE.replace(/oauth2: \{[^}]*\},/, "oauth2: OPTS,");
    const { findings, after } = await scanOne("sf/login.js", text);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => !f.edit)).toBe(true);
    expect(after).toBe(text);
  });
});

describe("buildSfProbe", () => {
  it("rebuilds a password grant from a jsforce login", async () => {
    expect(await buildSfProbe("a.js", JSFORCE, 7)).toEqual(passwordRequest("sf-login"));
  });
  it("rebuilds a SOAP login from simple-salesforce username login", async () => {
    expect(await buildSfProbe("a.py", PY_SOAP, 3)).toEqual(soapLoginRequest("sf-my-domain"));
  });
  it("reads the patched text as client credentials", async () => {
    const { after } = await scanOne("sf/login.js", JSFORCE);
    expect(await buildSfProbe("sf/login.js", after, 16)).toEqual(clientCredentialsRequest("sf-my-domain"));
  });
  it("skips when no login flow is left", async () => {
    expect(await buildSfProbe("a.js", `console.log("salesforce")`, 1)).toEqual({ skipped: expect.stringMatching(/no Salesforce login flow/) });
  });
  it("skips JWT bearer (it needs the org's key)", async () => {
    const t = `const r = await fetch(url + "/services/oauth2/token", { method: "POST", body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }) });`;
    expect(await buildSfProbe("a.js", t, 1)).toEqual({ skipped: expect.stringMatching(/JWT bearer/) });
  });
  it("skips files the engine cannot read", async () => {
    expect(await buildSfProbe("notes.bin", "grant_type=password", 1)).toMatchObject({ skipped: expect.any(String) });
  });
});

describe("sendProbe against the Salesforce stub", () => {
  it("reads the OAuth error shape", async () => {
    const out = await sendProbe(target, passwordRequest("sf-my-domain"), "SF-2027-02-20-PASSWORD-OAUTH");
    expect(out).toMatchObject({ status: 400, code: "invalid_grant", message: "authentication failure", failed: true });
  });
  it("gets a token for client credentials on My Domain", async () => {
    const out = await sendProbe(target, clientCredentialsRequest("sf-my-domain"), "SF-2027-02-20-PASSWORD-OAUTH");
    expect(out).toMatchObject({ status: 200, failed: false });
  });
  it("is refused for client credentials on the generic login host", async () => {
    const out = await sendProbe(target, clientCredentialsRequest("sf-login"), "SF-2027-02-20-PASSWORD-OAUTH");
    expect(out).toMatchObject({ status: 400, code: "invalid_grant", message: "request not supported on this domain" });
  });
  it("reads a SOAP fault", async () => {
    const out = await sendProbe(target, soapLoginRequest("sf-my-domain"), "SF-SUMMER27-SOAP-LOGIN");
    expect(out).toMatchObject({ status: 500, code: "INVALID_OPERATION", failed: true });
    expect(out.message).toMatch(/login\(\) is not available/);
  });
  it("throws when the Salesforce stub is missing", async () => {
    await expect(sendProbe({ baseUrl: llm.url, requests: () => [] }, passwordRequest("sf-login"), "x")).rejects.toThrow(/Salesforce stub/);
  });
});

describe("proveFinding for Salesforce", () => {
  it("jsforce login -> client credentials on My Domain is fail-pass", async () => {
    const { findings, after } = await scanOne("sf/login.js", JSFORCE);
    const p = await proveFinding(target, findings[0]!, JSFORCE, after);
    expect(p.verdict).toBe("fail-pass");
    expect((p.before as ProbeOutcome).code).toBe("invalid_grant");
    expect((p.after as ProbeOutcome).status).toBe(200);
  });

  it("grant swap that still posts to login.salesforce.com is still-failing", async () => {
    const { findings, after } = await scanOne("auth.py", PY_GRANT);
    expect(after).toContain('"grant_type": "client_credentials"');
    const p = await proveFinding(target, findings[0]!, PY_GRANT, after);
    expect(p.verdict).toBe("still-failing");
    expect((p.after as ProbeOutcome).message).toBe("request not supported on this domain");
  });

  it("the same grant swap on a My Domain URL is fail-pass", async () => {
    const { findings, after } = await scanOne("auth.py", PY_GRANT_MY_DOMAIN);
    const p = await proveFinding(target, findings[0]!, PY_GRANT_MY_DOMAIN, after);
    expect(p.verdict).toBe("fail-pass");
  });

  it("simple-salesforce username login -> consumer key login is fail-pass (SOAP)", async () => {
    const { findings, after } = await scanOne("app.py", PY_SOAP);
    expect(findings[0]!.ruleId).toBe("SF-SUMMER27-SOAP-LOGIN");
    const p = await proveFinding(target, findings[0]!, PY_SOAP, after);
    expect(p.verdict).toBe("fail-pass");
    expect((p.before as ProbeOutcome).request.encoding).toBe("soap");
  });

  it("unpatched login is reported as unpatched", async () => {
    const { findings } = await scanOne("sf/login.js", JSFORCE);
    const p = await proveFinding(target, findings[0]!, JSFORCE, null);
    expect(p.verdict).toBe("unpatched");
  });

  it("without the Salesforce stub the finding is not-probeable, not a crash", async () => {
    const { findings, after } = await scanOne("sf/login.js", JSFORCE);
    const p = await proveFinding({ baseUrl: llm.url, requests: () => [] }, findings[0]!, JSFORCE, after);
    expect(p.verdict).toBe("not-probeable");
  });
});

describe("suggestedDiff with overlapping edits", () => {
  it("keeps the wider rewrite and drops an id swap inside it", () => {
    const text = `a("gpt-4o"); b();\n`;
    const wide: Finding = { ruleId: "SF-2027-02-20-PASSWORD-OAUTH", file: "x.js", line: 1, column: 1, match: "", snippet: "", confidence: "high", engine: "sf-auth-cutover", edit: { start: 0, end: 17, replacement: "c();" } };
    const swap: Finding = { ...wide, ruleId: "OAI-2027-01-14-GPT4O", engine: "own", edit: { start: 3, end: 9, replacement: "gpt-6-luna" } };
    const d = suggestedDiff("x.js", text, [swap, wide]);
    expect(d).toContain("+c();");
    expect(d).not.toContain("gpt-6-luna");
  });
});
