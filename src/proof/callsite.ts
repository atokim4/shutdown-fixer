/**
 * Read the request a call site would send, from source text, in any language: the enclosing call or object
 * literal is found by bracket balance and its `key: value` / `key=value` pairs are read with regexes.
 * Identifiers are resolved one level through `name = "literal"` assignments and parameter defaults in the
 * same file (`voice: str = "onyx"`). Anything not literal stays unknown; the probe then says so.
 */
import { diffLines } from "../patch/diff.ts";
import { enclosingCall, lineStarts } from "../detect/text.ts";

export type SiteValue = string | number | boolean | string[];

export interface CallSite {
  /** 1-based line the site was read at. */
  line: number;
  /** Offsets of the call / object region the values came from. */
  start: number;
  end: number;
  values: Record<string, SiteValue>;
  /** Keys whose value was an identifier we could not resolve to a literal. */
  unresolved: string[];
  /**
   * Keys passed an explicit null (`None`, `null`, `nil`). They are left out of `values`, but they are still sent:
   * the Python SDKs serialize None as JSON null, and only omitting the argument drops the key. `undefined` is not
   * listed, since JSON.stringify drops it.
   */
  nulls: string[];
}

const KEYS = ["model", "temperature", "top_p", "top_k", "topP", "topK", "response_format", "responseFormat", "language", "languages", "voice", "timestamp_granularities", "grant_type"];
const CANON: Record<string, string> = { topP: "top_p", topK: "top_k", responseFormat: "response_format" };

const STRING = String.raw`"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|\x60([^\x60\n]*)\x60`;
const VALUE = new RegExp(String.raw`^\s*(?:${STRING}|(-?\d+(?:\.\d+)?)\b|(true|false|True|False)\b|\[([^\]\n]*)\]|([A-Za-z_$][\w$.]*))`);

function unquote(m: RegExpExecArray, base: number): string | undefined {
  return m[base] ?? m[base + 1] ?? m[base + 2];
}

/** Old line -> new line (1-based), or null when the line was removed. */
export function lineMap(before: string, after: string): (line: number) => number | null {
  const a = before.split("\n");
  const b = after.split("\n");
  const map = new Map<number, number>();
  // a change block (k lines out, j lines in) pairs its lines in order: an in-place edit keeps its line
  let removed: number[] = [];
  let added: number[] = [];
  const flush = () => {
    removed.forEach((oldLine, i) => {
      if (i < added.length) map.set(oldLine, added[i]!);
    });
    removed = [];
    added = [];
  };
  for (const e of diffLines(a, b)) {
    if (e.op === " ") {
      flush();
      map.set(e.a + 1, e.b + 1);
    } else if (e.op === "-") removed.push(e.a + 1);
    else added.push(e.b + 1);
  }
  flush();
  return (line) => map.get(line) ?? null;
}

/**
 * Where an old line lives in the new text: the same line, or for a removed line the nearest surviving line
 * above it (so a dropped `temperature:` line still finds its call).
 */
export function mapLine(before: string, after: string, line: number): { line: number; removed: boolean } {
  const m = lineMap(before, after);
  const direct = m(line);
  if (direct !== null) return { line: direct, removed: false };
  for (let l = line - 1; l >= 1; l--) {
    const up = m(l);
    if (up !== null) return { line: up, removed: true };
  }
  return { line: 1, removed: true };
}

function resolveIdentifier(text: string, name: string): string | undefined {
  // `engine.model` is a field of some other object: its value is not whatever `model = "..."` comes first in the
  // file. (A traced probe in a 10k-line file read `model=engine.model` as an unrelated `model: str = "gpt-5.6-sol"`
  // default, sent an OpenAI id to the Claude stub and got a false pass.) Only bare names and self/this/cls fields.
  const parts = name.split(".");
  if (parts.length > 2 || (parts.length === 2 && !/^(?:self|this|cls)$/.test(parts[0]!))) return undefined;
  const last = parts.pop()!;
  const esc = last.replace(/[$]/g, "\\$");
  // `NAME = "x"`, `const NAME = "x"`, `name: str = "x"` (default), `NAME := "x"`, `"NAME": "x"` in a config map
  const re = new RegExp(String.raw`(?<![\w$.])${esc}\s*(?::\s*[\w\[\]| .]+)?\s*:?=(?!=)\s*(?:${STRING})`, "g");
  let found: string | undefined;
  for (const m of text.matchAll(re)) {
    found = m[1] ?? m[2] ?? m[3];
    break;
  }
  return found;
}

function parseList(inner: string): string[] {
  return [...inner.matchAll(new RegExp(STRING, "g"))].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

/** Values of the request keys found inside the call / object around `line`. */
export function readCallSite(text: string, line: number): CallSite {
  const starts = lineStarts(text);
  const lineStart = starts[line - 1] ?? 0;
  const lineEnd = starts[line] ?? text.length;
  const firstNonWs = lineStart + (text.slice(lineStart, lineEnd).search(/\S/) + 1 || 1) - 1;
  let region = enclosingCall(text, firstNonWs);
  // a line that opens the call itself (`create(model="x", ...)`) is its own region
  const opens = text.slice(firstNonWs, lineEnd).search(/[({]/);
  if (opens !== -1) {
    const inner = enclosingCall(text, firstNonWs + opens + 1);
    if (inner.start <= firstNonWs + opens && inner.end > region.start) region = inner;
  }
  // a bare assignment outside any call (`MODEL = "whisper-1"`) reads just its own line
  if (!/[({]/.test(text[region.start] ?? "")) region = { start: lineStart, end: lineEnd };
  const body = text.slice(region.start, region.end);
  const values: Record<string, SiteValue> = {};
  const unresolved: string[] = [];
  const nulls: string[] = [];
  const keyRe = new RegExp(String.raw`(?<![\w$.-])(["']?)(${KEYS.join("|")})\1\s*\]?\s*(?:=(?!=)|:(?!:))`, "g");
  // form fields: formData.set('language', x) / form.append("model", m) / data.add_field("model", m)
  const formRe = new RegExp(String.raw`\.(?:set|append|add_field|AddField|WriteField)\(\s*(["'])(${KEYS.join("|")})\1\s*,`, "g");
  const lineBody = text.slice(lineStart, lineEnd);
  const pairs = [...body.matchAll(keyRe), ...[...lineBody.matchAll(formRe)].map((m) => Object.assign(m, { index: m.index + lineStart - region.start }))];
  for (const k of pairs) {
    const key = CANON[k[2]!] ?? k[2]!;
    if (key in values) continue;
    const v = VALUE.exec(body.slice(k.index + k[0].length));
    if (!v) continue;
    const str = unquote(v, 1);
    if (str !== undefined) values[key] = str;
    else if (v[4] !== undefined) values[key] = Number(v[4]);
    else if (v[5] !== undefined) values[key] = /^t/i.test(v[5]);
    else if (v[6] !== undefined) values[key] = parseList(v[6]);
    else if (v[7] !== undefined) {
      if (/^(?:None|null|nil)$/.test(v[7])) {
        nulls.push(key);
        continue;
      }
      if (v[7] === "undefined") continue;
      const lit = resolveIdentifier(text, v[7]);
      if (lit !== undefined) values[key] = lit;
      else unresolved.push(key);
    }
  }
  return { line, start: region.start, end: region.end, values, unresolved, nulls };
}

/** The quoted literal that starts at (line, column) or, failing that, the first quoted token on the line. */
export function literalAt(text: string, line: number, column: number): string | undefined {
  const starts = lineStarts(text);
  const ls = starts[line - 1];
  if (ls === undefined) return undefined;
  const le = starts[line] === undefined ? text.length : starts[line]! - 1;
  const lineStr = text.slice(ls, le);
  const at = column - 1;
  const quoteBefore = lineStr.slice(0, at).search(/["'`][^"'`]*$/);
  if (quoteBefore !== -1) {
    const q = lineStr[quoteBefore]!;
    const close = lineStr.indexOf(q, at);
    if (close !== -1) return lineStr.slice(quoteBefore + 1, close);
  }
  // unquoted YAML / .env value
  const bare = /^\s*[\w.-]+\s*[:=]\s*([\w.:/@-]+)\s*(?:#.*)?$/.exec(lineStr);
  return bare?.[1];
}
