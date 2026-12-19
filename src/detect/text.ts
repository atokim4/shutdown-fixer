/** Small text helpers shared by the detectors. Pure, no I/O. */

export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** 1-based line and column for an offset. `starts` from lineStarts(). */
export function position(starts: number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - starts[lo]! + 1 };
}

export function lineText(text: string, starts: number[], line: number): string {
  const start = starts[line - 1] ?? 0;
  const next = starts[line];
  return text.slice(start, next === undefined ? text.length : next - 1).replace(/\r$/, "");
}

const COMMENT_PREFIX = /^\s*(?:\/\/|#(?!!)|\*|\/\*|<!--|--\s)/;

/** True when the line is a comment line in any of the C / hash / SQL / HTML styles. */
export function isCommentLine(line: string): boolean {
  return COMMENT_PREFIX.test(line);
}

/**
 * Every quoted occurrence of `needle` as a whole string literal or as a whole token inside one
 * (so `"claude-opus-4-5"` and `'openai/gpt-4o'` match, `"gpt-4o-mini"` does not match needle `gpt-4o`).
 * Returns the offset of the needle itself.
 */
export function findQuotedTokens(text: string, needle: string): number[] {
  const out: number[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return out;
    from = at + needle.length;
    const before = text[at - 1];
    const tail = text.slice(at + needle.length, at + needle.length + 8);
    // a token inside a string: router prefixes (openai/, anthropic., claude/) before it, and the Bedrock
    // version suffix (-v1:0) or a Vertex @date after it are allowed
    const okBefore = before === undefined || /["'`/:=\s(\[,]/.test(before) || (before === "." && text.slice(at - 10, at - 1).endsWith("anthropic"));
    const okAfter = /^(?:$|["'`\s),\]}:;@]|-v\d)/.test(tail);
    if (!okBefore || !okAfter) continue;
    if (!insideQuotesOnLine(text, at)) continue;
    out.push(at);
  }
}

/** Whether the offset sits inside a '...', "..." or `...` on its own line. Cheap and good enough for ids. */
export function insideQuotesOnLine(text: string, offset: number): boolean {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  let quote: string | null = null;
  for (let i = lineStart; i < offset; i++) {
    const c = text[i]!;
    if (c === "\\") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") {
      quote = c;
    }
  }
  if (quote) return true;
  // YAML / TOML / .env values are often unquoted: `model: gpt-4o`, `MODEL=gpt-4o`
  const lineHead = text.slice(lineStart, offset);
  return /^\s*[\w.-]+\s*[:=]\s*$/.test(lineHead) || /^\s*-\s*$/.test(lineHead);
}

/** Region of the call or object literal that encloses `offset`, by bracket balance. Falls back to +-400 chars. */
export function enclosingCall(text: string, offset: number): { start: number; end: number } {
  let depth = 0;
  let start = -1;
  for (let i = offset; i >= 0 && offset - i < 4000; i--) {
    const c = text[i];
    if (c === ")" || c === "}" ) depth++;
    else if (c === "(" || c === "{") {
      if (depth === 0) {
        start = i;
        break;
      }
      depth--;
    }
  }
  if (start === -1) return { start: Math.max(0, offset - 400), end: Math.min(text.length, offset + 400) };
  const open = text[start];
  const close = open === "(" ? ")" : "}";
  depth = 0;
  for (let i = start; i < text.length && i - start < 8000; i++) {
    const c = text[i];
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return { start, end: i + 1 };
    }
  }
  return { start, end: Math.min(text.length, start + 800) };
}
