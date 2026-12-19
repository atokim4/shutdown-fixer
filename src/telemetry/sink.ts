/**
 * A local stand-in for Sentry's ingest endpoint. Point SENTRY_DSN at it (http://public@127.0.0.1:<port>/1) and
 * every envelope the SDK sends lands in memory and, optionally, in a JSONL file. Used by the span-tree tests and
 * to read a real run's traces without an account: `shutdown-fixer trace-sink --port 9000 --out traces.jsonl`.
 */
import { appendFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { gunzipSync, inflateSync, brotliDecompressSync } from "node:zlib";

export interface EnvelopeItem {
  type: string;
  header: Record<string, unknown>;
  payload: unknown;
}

export interface Envelope {
  header: Record<string, unknown>;
  items: EnvelopeItem[];
}

/** One span, flattened from either a transaction's spans[] or a span v2 container item. */
export interface CapturedSpan {
  span_id: string;
  parent_span_id: string | null;
  trace_id: string;
  op: string | null;
  name: string;
  status: string;
  start: number;
  end: number;
  attributes: Record<string, unknown>;
}

/** Parse the envelope wire format: header line, then (item header line, payload) pairs; `length` wins over newlines. */
export function parseEnvelope(buf: Buffer): Envelope {
  let pos = 0;
  const line = (): Buffer | null => {
    if (pos >= buf.length) return null;
    let end = buf.indexOf(0x0a, pos);
    if (end < 0) end = buf.length;
    const out = buf.subarray(pos, end);
    pos = end + 1;
    return out;
  };
  const head = line();
  if (!head) throw new Error("empty envelope");
  const env: Envelope = { header: JSON.parse(head.toString("utf8")), items: [] };
  while (pos < buf.length) {
    const ih = line();
    if (!ih || ih.length === 0) continue;
    const header = JSON.parse(ih.toString("utf8")) as Record<string, unknown>;
    let raw: Buffer;
    if (typeof header.length === "number") {
      raw = buf.subarray(pos, pos + header.length);
      pos += header.length;
      if (buf[pos] === 0x0a) pos++;
    } else raw = line() ?? Buffer.alloc(0);
    const text = raw.toString("utf8");
    let payload: unknown = text;
    try {
      payload = JSON.parse(text);
    } catch {
      /* attachments stay text */
    }
    env.items.push({ type: String(header.type), header, payload });
  }
  return env;
}

function attrValue(v: unknown): unknown {
  // span v2 attributes come as { type, value }
  if (v && typeof v === "object" && "value" in (v as object)) return (v as { value: unknown }).value;
  return v;
}

/** Every span in a list of envelopes: transaction roots, their child spans and span v2 (gen_ai) items. */
export function spansOf(envelopes: readonly Envelope[]): CapturedSpan[] {
  const out: CapturedSpan[] = [];
  for (const env of envelopes) {
    for (const item of env.items) {
      const p = item.payload as Record<string, any>;
      if (item.type === "transaction") {
        const trace = p.contexts?.trace ?? {};
        out.push({
          span_id: trace.span_id,
          parent_span_id: trace.parent_span_id ?? null,
          trace_id: trace.trace_id,
          op: trace.op ?? null,
          name: p.transaction,
          status: trace.status ?? "ok",
          start: p.start_timestamp,
          end: p.timestamp,
          attributes: { ...(trace.data ?? {}) },
        });
        for (const s of p.spans ?? []) {
          out.push({
            span_id: s.span_id,
            parent_span_id: s.parent_span_id ?? null,
            trace_id: s.trace_id,
            op: s.op ?? null,
            name: s.description ?? "",
            status: s.status ?? "ok",
            start: s.start_timestamp,
            end: s.timestamp,
            attributes: { ...(s.data ?? {}) },
          });
        }
      } else if (item.type === "span") {
        for (const s of (p.items ?? [p]) as Record<string, any>[]) {
          const attributes: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(s.attributes ?? {})) attributes[k] = attrValue(v);
          out.push({
            span_id: s.span_id,
            parent_span_id: s.parent_span_id ?? null,
            trace_id: s.trace_id,
            op: (attributes["sentry.op"] as string) ?? s.op ?? null,
            name: s.name ?? s.description ?? "",
            status: s.status ?? "ok",
            start: s.start_timestamp,
            end: s.end_timestamp ?? s.timestamp,
            attributes,
          });
        }
      }
    }
  }
  return out;
}

export interface RunningSink {
  dsn: string;
  envelopes: Envelope[];
  close(): Promise<void>;
}

function decode(body: Buffer, encoding: string | undefined): Buffer {
  if (encoding === "gzip") return gunzipSync(body);
  if (encoding === "deflate") return inflateSync(body);
  if (encoding === "br") return brotliDecompressSync(body);
  return body;
}

export async function startSink(opts: { port?: number; out?: string } = {}): Promise<RunningSink> {
  const envelopes: Envelope[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        try {
          if (req.method !== "POST" || !/\/api\/\d+\/envelope\/?/.test(req.url ?? "")) {
            res.writeHead(404).end();
            return;
          }
          const env = parseEnvelope(decode(Buffer.concat(chunks), req.headers["content-encoding"] as string | undefined));
          envelopes.push(env);
          if (opts.out) await appendFile(opts.out, JSON.stringify(env) + "\n");
          res.writeHead(200, { "content-type": "application/json" }).end("{}");
        } catch (e) {
          res.writeHead(400).end(String((e as Error).message));
        }
      })();
    });
  });
  await new Promise<void>((ok) => server.listen(opts.port ?? 0, "127.0.0.1", ok));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    dsn: `http://public@127.0.0.1:${port}/1`,
    envelopes,
    close: () => new Promise((ok) => server.close(() => ok())),
  };
}

/** Indented span tree, one line per span, for reading a captured run in a terminal. */
export function renderTree(spans: readonly CapturedSpan[]): string {
  const kids = new Map<string | null, CapturedSpan[]>();
  const ids = new Set(spans.map((s) => s.span_id));
  for (const s of spans) {
    const parent = s.parent_span_id && ids.has(s.parent_span_id) ? s.parent_span_id : null;
    (kids.get(parent) ?? kids.set(parent, []).get(parent)!).push(s);
  }
  for (const list of kids.values()) list.sort((a, b) => a.start - b.start);
  const lines: string[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const s of kids.get(parent) ?? []) {
      const a = s.attributes;
      const bits = [`${(s.end - s.start).toFixed(1)}s`];
      if (a["gen_ai.usage.input_tokens"] !== undefined) bits.push(`in=${a["gen_ai.usage.input_tokens"]} out=${a["gen_ai.usage.output_tokens"]}`);
      if (a["gen_ai.usage.cache_read.input_tokens"] !== undefined) bits.push(`cached=${a["gen_ai.usage.cache_read.input_tokens"]}`);
      if (s.status !== "ok") bits.push(`status=${s.status}${a["error.type"] ? ` (${a["error.type"]})` : ""}`);
      lines.push(`${"  ".repeat(depth)}${s.op ?? "?"}  ${s.name}  [${bits.join(", ")}]`);
      walk(s.span_id, depth + 1);
    }
  };
  walk(null, 0);
  return lines.join("\n");
}

export interface TraceTotals {
  /** gen_ai.chat spans, including ones that ended in an error. */
  chats: number;
  chatErrors: number;
  inputTokens: number;
  /** Prompt tokens the server answered from its prefix cache (gen_ai.usage.cache_read.input_tokens). */
  cachedTokens: number;
  outputTokens: number;
  toolCalls: number;
  brokenToolCalls: number;
  /** Tool calls with the same name and arguments as an earlier call in the same trace. */
  repeatedToolCalls: number;
  /** Wall time of the root span(s), seconds. */
  seconds: number;
  /** shutdown_fixer.stop on the invoke_agent span, or the error type when the agent span failed without one. */
  stop: string | null;
}

/** Run totals from captured spans: what one Sentry trace says about cost and tool-call health. */
export function traceTotals(spans: readonly CapturedSpan[]): TraceTotals {
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  const t: TraceTotals = { chats: 0, chatErrors: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, toolCalls: 0, brokenToolCalls: 0, repeatedToolCalls: 0, seconds: 0, stop: null };
  const seen = new Set<string>();
  const ids = new Set(spans.map((s) => s.span_id));
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const a = s.attributes;
    if (!s.parent_span_id || !ids.has(s.parent_span_id)) t.seconds += s.end - s.start;
    if (s.op === "gen_ai.chat") {
      t.chats++;
      if (s.status !== "ok") t.chatErrors++;
      t.inputTokens += num(a["gen_ai.usage.input_tokens"]);
      t.cachedTokens += num(a["gen_ai.usage.cache_read.input_tokens"]);
      t.outputTokens += num(a["gen_ai.usage.output_tokens"]);
    } else if (s.op === "gen_ai.execute_tool") {
      t.toolCalls++;
      if (s.status !== "ok") t.brokenToolCalls++;
      const key = `${String(a["gen_ai.tool.name"])}\u0000${String(a["gen_ai.tool.call.arguments"] ?? "")}`;
      if (seen.has(key)) t.repeatedToolCalls++;
      seen.add(key);
    } else if (s.op === "gen_ai.invoke_agent") {
      t.stop = (a["shutdown_fixer.stop"] as string | undefined) ?? (s.status !== "ok" ? String(a["error.type"] ?? "error") : "finished");
    }
  }
  t.seconds = Math.round(t.seconds * 10) / 10;
  return t;
}
