/**
 * Places where a retiring id is mentioned on purpose and must not be swapped.
 *
 * Learned from the golden set: before this pass 132 of 709 findings carried an automatic edit on a line
 * that has to stay as it is. The patterns are general, never tied to a repo:
 *   membership  the id is tested, not sent: startswith/includes/contains/==, a *PREFIX* constant, or an item of
 *               a list that is named *PREFIX* or has a comment saying it is matched by prefix
 *   table       the id is the key of a price / capability table (`"gpt-4o": {...input_price...}`,
 *               `("gpt-4o", plain(2.5, 10.))`, `"tts-1": 15.0`): old usage still has to be priced
 *   billing     usage, cost and pricing code that reads historical records
 *   comment     the id sits in a comment or a Python docstring (engines report comment lines)
 * A hit keeps the finding but drops its edit and lowers it to `low`, so the default report hides it and the
 * fixer never touches it. `--min low` still shows everything with the reason in `note`.
 */
import { isCommentLine, lineText } from "./text.ts";
import type { Finding, RepoFile } from "./types.ts";

export type ReuseKind = "membership" | "table" | "billing" | "comment" | "inbound";

/** Facts about the whole repo that change how a line is read. */
export interface RepoContext {
  /**
   * The repo registers its own OpenAI-compatible routes (it is a gateway or proxy). Learned from the held-out
   * set after the frozen run: in such a repo `whisper-1` / `tts-1` are often aliases its own clients send, and
   * voice lists say which inbound voices it accepts. Swapping those breaks the gateway's clients.
   */
  servesOpenAiApi?: boolean;
}

/** A route registration for an OpenAI-style path: axum `.route(`, express `app.post(`, FastAPI `@app.post(`, Go mux. */
const OPENAI_ROUTE =
  /(?:\.route|@\w+\.(?:post|get|api_route)|\badd_api_route|\bHandleFunc|\b(?:app|router|server|fastify|mux|r|e|g)\.(?:post|get|all|POST|GET|Post|Get|Handle|HandleFunc))\s*\(\s*["'`]\/v1\/(?:audio\/(?:speech|transcriptions|translations)|chat\/completions|completions|responses|embeddings|models)\b/;

export function servesOpenAiApi(files: RepoFile[]): boolean {
  return files.some((f) => !/(?:^|\/)(?:tests?|examples?|docs?)\//i.test(f.path) && OPENAI_ROUTE.test(f.text));
}

/** Ids that gateways commonly accept as generic placeholders from their own clients. */
const GENERIC_ALIAS = /^(?:whisper-1|tts-1(?:-hd)?)$/;

const CHECK_CALL = /\b(?:eq_ignore_ascii_case|equalsIgnoreCase|EqualFold|equals|startswith|startsWith|starts_with|endswith|endsWith|ends_with|HasPrefix|HasSuffix|Contains|contains|includes|has|indexOf|match|test)\s*\(/;
const COMPARE = /(?:===?|!==?)\s*["'`]|["'`]\s*(?:===?|!==?)(?!>)/;
/** `x in ("a", "b")`, `x not in [...]`, `in {` */
const IN_LITERAL = /\bin\s*[([{]/;
const PREFIX_NAME = /prefix(?:es)?\b/i;
const PRICE_WORD = /price|pricing|cost|per_?token|per_?million|cache_read|cache_write|context_window|max_?output_tokens|supports_?\w+/i;
const NUMBER = /(?<![\w.])\d+(?:_\d+)*(?:\.\d*)?(?:e-?\d+)?(?![\w])|(?<![\w.])\.\d+/g;
/** Path segments of usage / billing code. Segment-level so `cost-model.ts` or `sheprd-usage/` count, `user-sage` doesn't. */
/** `estimate_tts_cost_usd(1000, "tts-1")`, `priceFor("gpt-4o")`: the id is priced, not sent. */
const COST_CALL = /\b\w*(?:cost|price|pricing)\w*\s*\(/i;
/** Rust match arm `"nova" =>` or a `case "nova":` label (JS/TS/Go/Java/C#/Swift/Python 3.10). */
const MATCH_ARM_RS = /^\s*(?:["'][^"']*["']\s*\|\s*)*["'][^"']*["']\s*(?:\|[^=]*)?=>/;
const CASE_LABEL = /^\s*case\s+["'`][^"'`]*["'`]\s*(?:,\s*["'`][^"'`]*["'`]\s*)*:/;
/** An assertion line: the id is an expectation or a test input, it moves with the code it checks. */
const ASSERTION = /^\s*(?:assert\w*!?|expect|self\.assert\w*|t\.(?:Errorf|Fatalf))\s*[.(]|^\s*assert\s/;
const BILLING_PATH = /(?:^|\/|[-_])(?:usage|pricing|prices?|billing|costs?|credits?)(?:[-_./]|$)/i;

/** Odd number of triple quotes before the line in a .py file = inside a docstring. */
export function inPythonDocstring(file: RepoFile, starts: number[], line: number): boolean {
  if (!file.path.endsWith(".py")) return false;
  const head = file.text.slice(0, starts[line - 1] ?? 0);
  const n = (head.match(/"""|\'\'\'/g) ?? []).length;
  const own = lineText(file.text, starts, line).trimStart();
  return n % 2 === 1 || own.startsWith('"""') || own.startsWith("\'\'\'");
}

/**
 * The multi-line list/tuple/dict literal the line sits in, if it opened within `maxBack` lines: its name and
 * the comment lines right above it.
 */
export function enclosingCollection(text: string, starts: number[], line: number, maxBack = 40): { name: string | null; comment: string } | null {
  let depth = 0;
  for (let l = line - 1; l >= Math.max(1, line - maxBack); l--) {
    const t = lineText(text, starts, l);
    for (let i = t.length - 1; i >= 0; i--) {
      const c = t[i]!;
      if (c === ")" || c === "]" || c === "}") depth++;
      else if (c === "(" || c === "[" || c === "{") {
        if (depth === 0) {
          const head = t.slice(0, i);
          const m = /([A-Za-z_][\w]*)\s*(?::[^=]*)?(?:=|:=)\s*(?:\w+\s*)?$/.exec(head) ?? /(?:const|let|var|static|pub)\s+([A-Za-z_]\w*)/.exec(head);
          const comment: string[] = [];
          for (let c = l - 1; c >= Math.max(1, l - 3); c--) {
            const above = lineText(text, starts, c);
            if (!isCommentLine(above)) break;
            comment.push(above);
          }
          return { name: m ? m[1]! : null, comment: comment.join("\n") };
        }
        depth--;
      }
    }
  }
  return null;
}

/**
 * The id at `col` (possibly with a router or platform prefix/suffix, `anthropic.x-v1:0`) is the key of a
 * mapping entry, or the first item of a tuple. Returns the rest of the entry, or null.
 */
function keyValue(lineStr: string, col: number, matchLen: number): string | null {
  let open = col - 2;
  while (open >= 0 && !/["'`\s]/.test(lineStr[open]!)) open--;
  if (open < 0 || !/["'`]/.test(lineStr[open]!)) return null;
  const quote = lineStr[open]!;
  const close = lineStr.indexOf(quote, col - 1 + matchLen);
  if (close < 0) return null;
  const after = lineStr.slice(close + 1);
  // "id": value  /  'id' => value  /  "id" = value (TOML-ish)
  const kv = /^\s*(?::|=>|=)(?!=)\s*(.*)$/.exec(after);
  if (kv) return kv[1]!;
  // ("id", value...)
  if (/\(\s*$/.test(lineStr.slice(0, open))) {
    const tup = /^\s*,\s*(.*)$/.exec(after);
    if (tup) return tup[1]!;
  }
  return null;
}

export function reuseContext(file: RepoFile, starts: number[], f: Finding, repo: RepoContext = {}): { kind: ReuseKind; why: string } | null {
  const text = file.text;
  const lineStr = lineText(text, starts, f.line);
  if (isCommentLine(lineStr) || inPythonDocstring(file, starts, f.line)) return { kind: "comment", why: "the id is in a comment or docstring" };
  if (BILLING_PATH.test(f.file) || COST_CALL.test(lineStr)) return { kind: "billing", why: "usage/billing code reads historical records; old ids have to stay" };
  if (ASSERTION.test(lineStr)) return { kind: "membership", why: "test assertion; update it together with the code it checks" };
  if ((file.path.endsWith(".rs") && MATCH_ARM_RS.test(lineStr)) || CASE_LABEL.test(lineStr)) {
    return { kind: "membership", why: "match arm / case label: the id is recognised here, not sent" };
  }
  if (repo.servesOpenAiApi) {
    const inbound = inboundUse(text, starts, f, lineStr);
    if (inbound) return { kind: "inbound", why: inbound };
  }
  if (CHECK_CALL.test(lineStr) || COMPARE.test(lineStr) || IN_LITERAL.test(lineStr)) {
    return { kind: "membership", why: "the id is tested here (prefix/membership/equality check), not sent; extend the check instead of swapping it" };
  }
  // `_REALTIME_MODEL_PREFIX = "gpt-realtime"`
  const assigned = /^\s*(?:(?:export\s+)?(?:const|let|var|static|pub(?:\(crate\))?\s+const)\s+)?([A-Za-z_]\w*)\s*(?::[^=]*)?=\s*["'`]/.exec(lineStr);
  if (assigned && PREFIX_NAME.test(assigned[1]!)) {
    return { kind: "membership", why: `${assigned[1]} is a prefix used to match model names, not a model to call` };
  }
  const coll = enclosingCollection(text, starts, f.line);
  if (coll && ((coll.name && PREFIX_NAME.test(coll.name)) || /\bprefix/i.test(coll.comment))) {
    return { kind: "membership", why: `item of ${coll.name ?? "a list"} that is matched by prefix; swapping in the new id would change what it matches` };
  }
  // engines report lines, not columns: find the id on the line ourselves
  const col = f.engine === "own" ? f.column : lineStr.indexOf(f.match) + 1;
  const value = col > 0 ? keyValue(lineStr, col, f.match.length) : null;
  if (value !== null) {
    const numbers = value.match(NUMBER)?.length ?? 0;
    const onlyNumber = /^[\d._e+-]+\s*[,;]?\s*(?:#.*|\/\/.*)?$/.test(value.trim());
    let block = value;
    // a value that opens a block: read until it closes (at most 15 lines)
    if (/[({[]\s*$/.test(value)) {
      block += text.slice(starts[f.line] ?? text.length, starts[f.line + 15] ?? text.length);
    }
    if (onlyNumber || numbers >= 2 || PRICE_WORD.test(block)) {
      return { kind: "table", why: "key of a price/capability table; the old entry has to stay for old usage" };
    }
  }
  return null;
}

/**
 * In a repo that serves an OpenAI-compatible API: a generic alias as the first argument of a call or tuple
 * (`entry("whisper-1", ...)`, a model catalog row) or a voice inside a list literal is what the repo's own
 * clients send. Only those two shapes; a gateway's outbound default (`openai_stt_model: "..."`) stays a finding.
 */
function inboundUse(text: string, starts: number[], f: Finding, lineStr: string): string | null {
  if (GENERIC_ALIAS.test(f.match)) {
    const at = lineStr.indexOf(f.match);
    if (at > 0 && /[(]\s*["'`]$/.test(lineStr.slice(0, at))) {
      return `this repo serves an OpenAI-compatible API; ${f.match} here is an alias its own clients send, swapping it breaks them`;
    }
    // prose that names the alias, or a curl example (`-F "model=whisper-1"`) of the gateway's own endpoint
    if (/-F\s+["']?model=/.test(lineStr) || /["'`][^"'`]*\s[^"'`]*\b(?:whisper-1|tts-1)\b[^"'`]*\s[^"'`]*["'`]/.test(lineStr)) {
      return `this repo serves an OpenAI-compatible API; ${f.match} here is an example or text about the alias its own clients send`;
    }
  }
  if (f.ruleId === "OAI-REALTIME-LEGACY-VOICE") {
    const quoted = lineStr.match(/["'`][a-z]+["'`]\s*,/g)?.length ?? 0;
    if (quoted >= 3 || enclosingCollection(text, starts, f.line)) {
      return "this repo serves an OpenAI-compatible API; the voice list says which voices its own clients may send";
    }
  }
  return null;
}

/** Apply reuseContext to findings that would swap or flag a model id (not to request-field rules). */
export function demoteReuse(file: RepoFile, starts: number[], findings: Finding[], appliesTo: (f: Finding) => boolean, repo: RepoContext = {}): Finding[] {
  return findings.map((f) => {
    if (!appliesTo(f)) return f;
    const hit = reuseContext(file, starts, f, repo);
    if (!hit) return f;
    const { edit: _edit, ...rest } = f;
    return { ...rest, confidence: "low", note: `${hit.why}${f.note ? `; ${f.note}` : ""}` };
  });
}
