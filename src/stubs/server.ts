import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createStub as createSalesforceStub, type Stub as SalesforceStub, type StubOptions as SalesforceOptions } from "../../engines/sf-auth-cutover/src/stub/server.ts";
import { createLlmStub, type LlmStub, type LlmStubOptions } from "./llm.ts";

export type FetchHandler = (req: Request) => Response | Promise<Response>;

export interface Listening {
  url: string;
  port: number;
  close(): Promise<void>;
}

async function toRequest(req: IncomingMessage, port: number): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v !== undefined) headers.set(k, v);
  }
  const body = chunks.length && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined;
  const host = req.headers.host ?? `127.0.0.1:${port}`;
  return new Request(`http://${host}${req.url ?? "/"}`, { method: req.method, headers, ...(body ? { body } : {}) });
}

async function send(res: ServerResponse, out: Response): Promise<void> {
  const headers: Record<string, string> = {};
  out.headers.forEach((v, k) => (headers[k] = v));
  res.writeHead(out.status, headers);
  res.end(Buffer.from(await out.arrayBuffer()));
}

/** Serve a fetch handler on 127.0.0.1 (never on a public interface). Port 0 = pick a free one. */
export async function listen(handler: FetchHandler, port = 0): Promise<Listening> {
  let bound = port;
  const server: Server = createServer((req, res) => {
    toRequest(req, bound)
      .then((r) => handler(r))
      .then((out) => send(res, out))
      .catch((e: unknown) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `stub crashed: ${(e as Error).message}`, type: "stub_error" } }));
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  bound = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${bound}`,
    port: bound,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export interface RunningLlmStub extends Listening {
  stub: LlmStub;
  /** Base URLs the way SDKs want them. */
  openaiBaseUrl: string;
  anthropicBaseUrl: string;
}

export async function startLlmStub(opts: LlmStubOptions = {}, port = 0): Promise<RunningLlmStub> {
  const stub = createLlmStub(opts);
  const l = await listen((r) => stub.handle(r), port);
  return { ...l, stub, openaiBaseUrl: `${l.url}/v1`, anthropicBaseUrl: l.url };
}

export interface RunningSalesforceStub extends Listening {
  stub: SalesforceStub;
  /** 127.0.0.1:<port> plays the org's My Domain. */
  myDomainUrl: string;
  /** localhost:<port> plays login.salesforce.com, so the host checks behave like the real thing. */
  loginUrl: string;
}

/** sf-auth-cutover's Salesforce stub (password flow blocked by default, like after 2027-02-20). */
export async function startSalesforceStub(opts: Omit<SalesforceOptions, "myDomainHost"> & { myDomainHost?: string }): Promise<RunningSalesforceStub> {
  const stub = createSalesforceStub({ passwordFlow: "blocked", ...opts, myDomainHost: opts.myDomainHost ?? "pending" });
  const l = await listen((r) => stub.app.fetch(r));
  if (!opts.myDomainHost) {
    stub.options.myDomainHost = `127.0.0.1:${l.port}`;
    stub.options.loginHosts = [`localhost:${l.port}`];
  }
  return { ...l, stub, myDomainUrl: `http://127.0.0.1:${l.port}`, loginUrl: `http://localhost:${l.port}` };
}

/** Fixed test identities for the Salesforce stub. Not secrets: they only open the local stub. */
export const SF_STUB = { clientId: "stub-client", clientSecret: "stub-secret", username: "api@stub.test", password: "stub-password" } as const;

/**
 * The Salesforce stub seeded with SF_STUB: one connected app whose client credentials Run As user is SF_STUB.username,
 * password flow blocked (after 2027-02-20) and SOAP login() retired (Summer '27; that fault body is not published,
 * so SOAP verdicts rest on an assumed body, as the rule says).
 */
export function startSeededSalesforceStub(soapLogin: "allowed" | "retired" = "retired"): Promise<RunningSalesforceStub> {
  return startSalesforceStub({
    soapLogin,
    clients: { [SF_STUB.clientId]: { secret: SF_STUB.clientSecret, runAsUser: SF_STUB.username } },
    users: { [SF_STUB.username]: { password: SF_STUB.password, userId: "005000000000001" } },
  });
}
