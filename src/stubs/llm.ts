/**
 * Fetch-style handler that behaves like the OpenAI and Anthropic APIs after the 2027 shutdown wave.
 * Everything a probe needs to see is here: 404 for retired ids, 400 for request shapes the replacement
 * rejects, a 200 with a recognisable body for everything else. Each request is recorded so a probe can
 * assert what actually went over the wire (e.g. that `languages[]` arrived).
 */
import { RULES, ruleForModel } from "../registry/rules.ts";
import type { Rule } from "../registry/types.ts";
import { rejectsSampling, samplingRemovedForAll } from "./claude-models.ts";

export interface RecordedRequest {
  method: string;
  path: string;
  model: string | null;
  fields: Record<string, string | string[]>;
  status: number;
  ruleId: string | null;
}

export interface LlmStubOptions {
  /** The day the stub pretends it is. Rules whose shutdown is on or before it fail. Default 2027-03-01. */
  asOf?: string;
}

export interface LlmStub {
  handle(req: Request): Promise<Response>;
  readonly requests: RecordedRequest[];
  asOf: string;
}

const SAMPLING = ["temperature", "top_p", "top_k"] as const;
const TRANSCRIBE_FORMATS_REJECTED = new Set(["verbose_json", "diarized_json", "srt", "vtt", "text"]);
const LEGACY_VOICES = new Set(RULES.find((r) => r.id === "OAI-REALTIME-LEGACY-VOICE")!.ids);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function oaiError(status: number, code: string, message: string, param: string | null = null): Response {
  return json(status, { error: { message, type: "invalid_request_error", param, code } });
}

function antError(status: number, type: string, message: string): Response {
  return json(status, { type: "error", error: { type, message } });
}

/** Multipart and JSON bodies as a flat map. Repeated keys (languages[]) become arrays. */
async function readFields(req: Request): Promise<Record<string, unknown>> {
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("multipart/form-data") || type.includes("application/x-www-form-urlencoded")) {
    const form = await req.formData();
    const out: Record<string, string | string[]> = {};
    for (const [key, value] of form.entries()) {
      const v = typeof value === "string" ? value : `<file ${value.name || "blob"} ${value.size}B>`;
      const prev = out[key];
      out[key] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
    }
    return out;
  }
  const text = await req.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return { __invalid_json: text.slice(0, 200) };
  }
}

function flat(fields: Record<string, unknown>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) out[k] = v.map((x) => (typeof x === "string" ? x : JSON.stringify(x)));
    else out[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

function isShutDown(rule: Rule | undefined, asOf: string): rule is Rule {
  return !!rule && rule.shutdown !== null && rule.shutdown <= asOf;
}

/** Voice of a Realtime session request: GA shape session.audio.output.voice, beta shape voice / session.voice. */
function realtimeVoice(fields: Record<string, unknown>): string | null {
  const session = (fields.session ?? fields) as { voice?: unknown; audio?: { output?: { voice?: unknown } } };
  const v = session.audio?.output?.voice ?? session.voice ?? fields.voice;
  return typeof v === "string" ? v : null;
}

export function createLlmStub(opts: LlmStubOptions = {}): LlmStub {
  const requests: RecordedRequest[] = [];
  const stub: LlmStub = {
    requests,
    asOf: opts.asOf ?? "2027-03-01",
    async handle(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const path = url.pathname.replace(/\/+$/, "");
      const fields = req.method === "POST" ? await readFields(req) : {};
      // Vertex puts the model in the path: /v1/projects/p/locations/l/publishers/anthropic/models/<model>:rawPredict
      const vertex = /\/publishers\/anthropic\/models\/([^/:]+):(?:raw|streamRaw)Predict$/.exec(path);
      const sessionModel = (fields.session as { model?: unknown } | undefined)?.model;
      const model =
        typeof fields.model === "string" ? fields.model : typeof sessionModel === "string" ? sessionModel : vertex ? decodeURIComponent(vertex[1]!) : null;
      const record = (res: Response, ruleId: string | null): Response => {
        requests.push({ method: req.method, path, model, fields: flat(fields), status: res.status, ruleId });
        return res;
      };

      if (req.method === "GET" && path === "/v1/models") {
        return record(json(200, { object: "list", data: [] }), null);
      }
      if (req.method !== "POST") return record(oaiError(405, "method_not_allowed", `${req.method} not supported by the stub`), null);
      if ("__invalid_json" in fields) return record(oaiError(400, "invalid_json", "We could not parse the JSON body of your request."), null);

      // ------------------------------------------------------------ Anthropic Messages (first-party and Vertex)
      if (path === "/v1/messages" || vertex) {
        if (!model) return record(antError(400, "invalid_request_error", "model: Field required"), null);
        const rule = ruleForModel(model);
        if (isShutDown(rule, stub.asOf)) {
          return record(antError(404, "not_found_error", `model: ${model}`), rule.id);
        }
        const version = req.headers.get("anthropic-version");
        for (const p of SAMPLING) {
          if (!(p in fields)) continue;
          const all = samplingRemovedForAll(version);
          const nonDefault = !(p === "temperature" && Number(fields[p]) === 1);
          if (all || (rejectsSampling(model) && nonDefault)) {
            return record(
              antError(400, "invalid_request_error", `${p}: Extra inputs are not permitted for ${model}`),
              "ANT-SAMPLING-400",
            );
          }
        }
        return record(
          json(200, {
            id: "msg_stub",
            type: "message",
            role: "assistant",
            model,
            content: [{ type: "text", text: "stub ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 2 },
          }),
          null,
        );
      }

      // ------------------------------------------------------------ OpenAI
      if (path === "/v1/audio/translations") {
        const rule = RULES.find((r) => r.id === "OAI-2027-02-26-TRANSLATIONS")!;
        if (isShutDown(rule, stub.asOf)) {
          return record(oaiError(404, "not_found", "Invalid URL (POST /v1/audio/translations)"), rule.id);
        }
      }
      if (!model) return record(oaiError(400, "missing_required_parameter", "you must provide a model parameter", "model"), null);
      const rule = ruleForModel(model);
      if (isShutDown(rule, stub.asOf)) {
        return record(oaiError(404, "model_not_found", `The model \`${model}\` does not exist or you do not have access to it.`), rule.id);
      }

      if (path === "/v1/audio/transcriptions") {
        if (model === "gpt-transcribe") {
          const format = typeof fields.response_format === "string" ? fields.response_format : "json";
          if (TRANSCRIBE_FORMATS_REJECTED.has(format)) {
            return record(
              oaiError(400, "invalid_value", `response_format '${format}' is not compatible with model 'gpt-transcribe'. Use json.`, "response_format"),
              "OAI-TRANSCRIBE-RESPONSE-FORMAT",
            );
          }
          if ("timestamp_granularities[]" in fields || "timestamp_granularities" in fields) {
            return record(
              oaiError(400, "invalid_value", "timestamp_granularities requires response_format verbose_json, which gpt-transcribe does not support.", "timestamp_granularities"),
              "OAI-TRANSCRIBE-RESPONSE-FORMAT",
            );
          }
          if ("language" in fields && ("languages[]" in fields || "languages" in fields)) {
            return record(oaiError(400, "invalid_value", "Send either language or languages, not both.", "language"), "OAI-TRANSCRIBE-LANGUAGES");
          }
          const raw = fields["languages[]"] ?? fields.languages;
          const languages = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
          // the hint the caller meant to send, as the server would see it: a lone `language` is not part of the contract
          return record(json(200, { text: "stub transcript", languages, ignored: "language" in fields ? ["language"] : [] }), "language" in fields ? "OAI-TRANSCRIBE-LANGUAGES" : null);
        }
        return record(json(200, { text: "stub transcript" }), null);
      }

      if (path === "/v1/audio/speech") {
        // Realtime models are served over Realtime sessions, not this endpoint (our assumption of the exact error)
        if (/realtime/.test(model)) {
          return record(oaiError(400, "invalid_value", `The model \`${model}\` is not supported on /v1/audio/speech. Use a Realtime session.`, "model"), "OAI-2027-01-06-TTS");
        }
        return record(new Response(new Uint8Array([0x49, 0x44, 0x33]), { status: 200, headers: { "content-type": "audio/mpeg" } }), null);
      }

      if (path === "/v1/realtime/client_secrets" || path === "/v1/realtime/sessions") {
        const voice = realtimeVoice(fields);
        if (voice && LEGACY_VOICES.has(voice)) {
          return record(
            oaiError(400, "invalid_value", `Invalid value: '${voice}'. Supported values are: alloy, ash, ballad, coral, echo, sage, shimmer, verse, marin, cedar.`, "session.audio.output.voice"),
            "OAI-REALTIME-LEGACY-VOICE",
          );
        }
        return record(json(200, { value: "ek_stub", expires_at: 0, session: { type: "realtime", model } }), null);
      }

      if (path === "/v1/chat/completions") {
        return record(
          json(200, {
            id: "chatcmpl-stub",
            object: "chat.completion",
            model,
            choices: [{ index: 0, message: { role: "assistant", content: "stub ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
          }),
          null,
        );
      }
      if (path === "/v1/responses") {
        return record(
          json(200, {
            id: "resp_stub",
            object: "response",
            model,
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "stub ok" }] }],
          }),
          null,
        );
      }
      if (path === "/v1/embeddings") {
        return record(json(200, { object: "list", model, data: [{ object: "embedding", index: 0, embedding: [0, 0, 0] }] }), null);
      }
      if (path === "/v1/images/generations") {
        return record(json(200, { created: 0, data: [{ b64_json: "" }] }), null);
      }
      return record(oaiError(404, "not_found", `Invalid URL (POST ${path})`), null);
    },
  };
  return stub;
}
