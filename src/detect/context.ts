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

export type ReuseKind = "membership" | "table" | "billing" | "comment";

const CHECK_CALL = /\b(?:startswith|startsWith|starts_with|endswith|endsWith|ends_with|HasPrefix|HasSuffix|Contains|contains|includes|has|indexOf|match|test)\s*\(/;
const COMPARE = /(?:===?|!==?)\s*["'`]|["'`]\s*(?:===?|!==?)(?!>)/;
/** `x in ("a", "b")`, `x not in [...]`, `in {` */
const IN_LITERAL = /\bin\s*[([{]/;
const PREFIX_NAME = /prefix(?:es)?\b/i;
const PRICE_WORD = /price|pricing|cost|per_?token|per_?million|cache_read|cache_write|context_window|max_?output_tokens|supports_?\w+/i;
const NUMBER = /(?<![\w.])\d+(?:_\d+)*(?:\.\d*)?(?:e-?\d+)?(?![\w])|(?<![\w.])\.\d+/g;
/** Path segments of usage / billing code. Segment-level so `cost-model.ts` or `sheprd-usage/` count, `user-sage` doesn't. */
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

export function reuseContext(file: RepoFile, starts: number[], f: Finding): { kind: ReuseKind; why: string } | null {
  const text = file.text;
  const lineStr = lineText(text, starts, f.line);
  if (isCommentLine(lineStr) || inPythonDocstring(file, starts, f.line)) return { kind: "comment", why: "the id is in a comment or docstring" };
  if (BILLING_PATH.test(f.file)) return { kind: "billing", why: "usage/billing code reads historical records; old ids have to stay" };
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

/** Apply reuseContext to findings that would swap or flag a model id (not to request-field rules). */
export function demoteReuse(file: RepoFile, starts: number[], findings: Finding[], appliesTo: (f: Finding) => boolean): Finding[] {
  return findings.map((f) => {
    if (!appliesTo(f)) return f;
    const hit = reuseContext(file, starts, f);
    if (!hit) return f;
    const { edit: _edit, ...rest } = f;
    return { ...rest, confidence: "low", note: `${hit.why}${f.note ? `; ${f.note}` : ""}` };
  });
}
