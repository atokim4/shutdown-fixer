/**
 * Salesforce contract probe. A login is not one literal we can lift from the line, so the request is rebuilt from
 * the flow sf-auth-cutover's detector classifies at the call site (the same parser that found it), and the host is
 * read from the code around that flow:
 *   - password grant or jsforce/simple-salesforce username login -> POST /services/oauth2/token grant_type=password
 *   - SOAP login()                                               -> POST /services/Soap/u/64.0 <login>
 *   - client credentials                                          -> POST /services/oauth2/token grant_type=client_credentials
 * A flow whose nearby code names login.salesforce.com / test.salesforce.com goes to the stub's generic login host,
 * where client credentials is refused (it only works on My Domain); anything else goes to the My Domain host.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { classifyFile } from "../../engines/sf-auth-cutover/src/detector/index.ts";
import { scanJs } from "../../engines/sf-auth-cutover/src/detector/js.ts";
import { scanPython } from "../../engines/sf-auth-cutover/src/detector/python.ts";
import { scanText } from "../../engines/sf-auth-cutover/src/detector/text.ts";
import type { Finding as SfFinding, Flow } from "../../engines/sf-auth-cutover/src/detector/types.ts";
import { SF_STUB } from "../stubs/server.ts";
import type { ProbeRequest, ProbeSkip } from "./probe.ts";

/** How far (in lines) a classified flow may sit from the finding and still be its call. */
const NEAR = 8;
const GENERIC_LOGIN = /\b(?:login|test)\.salesforce\.com\b/i;
const SOAP_VERSION = "64.0";

const cache = new Map<string, SfFinding[]>();

/** Every flow the engine classifies in one file's text (config hints dropped: they are not requests). */
export async function sfFlows(file: string, text: string): Promise<SfFinding[]> {
  const key = `${file}\u0000${text}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const kind = classifyFile(file);
  let found: SfFinding[] = [];
  if (kind?.lang === "js") found = scanJs(file, text);
  else if (kind?.lang === "text") found = scanText(file, text, kind.kind);
  else if (kind?.lang === "py") {
    const dir = await mkdtemp(join(tmpdir(), "sf-probe-"));
    try {
      const path = join(dir, basename(file));
      await writeFile(path, text);
      found = (await scanPython([path])).findings;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  found = found.filter((f) => f.flow !== "config-hint");
  if (cache.size > 200) cache.clear();
  cache.set(key, found);
  return found;
}

const RETIRING: ReadonlySet<Flow> = new Set(["oauth-password", "username-password", "soap-login"]);

function nearest(flows: SfFinding[], line: number, pick: (f: SfFinding) => boolean, within = NEAR): SfFinding | undefined {
  return flows
    .filter((f) => pick(f) && Math.abs(f.line - line) <= within)
    .sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))[0];
}

/** "sf-login" when the code around `line` names a generic login host, else "sf-my-domain". */
export function hostFor(text: string, line: number): "sf-login" | "sf-my-domain" {
  const lines = text.split("\n");
  const around = lines.slice(Math.max(0, line - 1 - NEAR), line + NEAR).join("\n");
  return GENERIC_LOGIN.test(around) ? "sf-login" : "sf-my-domain";
}

function token(target: ProbeRequest["target"], fields: Record<string, string>): ProbeRequest {
  return { path: "/services/oauth2/token", headers: {}, body: fields, multipart: false, encoding: "form", target };
}

export function passwordRequest(target: ProbeRequest["target"]): ProbeRequest {
  return token(target, { grant_type: "password", client_id: SF_STUB.clientId, client_secret: SF_STUB.clientSecret, username: SF_STUB.username, password: SF_STUB.password });
}

export function clientCredentialsRequest(target: ProbeRequest["target"]): ProbeRequest {
  return token(target, { grant_type: "client_credentials", client_id: SF_STUB.clientId, client_secret: SF_STUB.clientSecret });
}

export function soapLoginRequest(target: ProbeRequest["target"]): ProbeRequest {
  return {
    path: `/services/Soap/u/${SOAP_VERSION}`,
    headers: { "content-type": "text/xml; charset=utf-8", soapaction: "login" },
    body: { username: SF_STUB.username, password: SF_STUB.password },
    multipart: false,
    encoding: "soap",
    target,
  };
}

/**
 * Rebuild the login request at `line` of `text`. The retiring flow nearest the line wins; when none is left (the
 * patched text), the client credentials flow nearest the line (anywhere in the file) is what the code sends now.
 */
export async function buildSfProbe(file: string, text: string, line: number): Promise<ProbeRequest | ProbeSkip> {
  const flows = await sfFlows(file, text);
  const old = nearest(flows, line, (f) => RETIRING.has(f.flow));
  if (old) return old.flow === "soap-login" ? soapLoginRequest(hostFor(text, old.line)) : passwordRequest(hostFor(text, old.line));
  const cc = nearest(flows, line, (f) => f.flow === "client-credentials", Number.MAX_SAFE_INTEGER);
  if (cc) return clientCredentialsRequest(hostFor(text, cc.line));
  if (flows.some((f) => f.flow === "jwt-bearer")) return { skipped: "JWT bearer needs the org's signing key; prove it with a repo test" };
  return { skipped: "no Salesforce login flow left at this call site" };
}

/** XML envelope for a SOAP probe body. */
export function soapEnvelope(body: Record<string, unknown>): string {
  const esc = (v: unknown) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return (
    '<?xml version="1.0" encoding="utf-8"?><env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/" ' +
    'xmlns:urn="urn:partner.soap.sforce.com"><env:Body><urn:login>' +
    `<urn:username>${esc(body.username)}</urn:username><urn:password>${esc(body.password)}</urn:password>` +
    "</urn:login></env:Body></env:Envelope>"
  );
}
