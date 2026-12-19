/**
 * Unified diffs: create, parse, apply. No fuzz: every context and removed line must match exactly.
 * A hunk may move by a whole number of lines (the model miscounted, or an earlier hunk changed the length),
 * but only when its full old text occurs exactly once near the stated line. Otherwise the patch is refused.
 */

export type LineOp = " " | "-" | "+";

export interface HunkLine {
  op: LineOp;
  text: string;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: HunkLine[];
  /** "\ No newline at end of file" after the last old / new line. */
  oldNoEol?: boolean;
  newNoEol?: boolean;
}

export interface FilePatch {
  /** Repo-relative path, null for /dev/null (file created). */
  oldPath: string | null;
  /** Repo-relative path, null for /dev/null (file deleted). */
  newPath: string | null;
  hunks: Hunk[];
}

export class PatchError extends Error {
  constructor(
    message: string,
    readonly file?: string,
    readonly hunk?: number,
  ) {
    super(file ? `${file}${hunk !== undefined ? ` hunk ${hunk + 1}` : ""}: ${message}` : message);
    this.name = "PatchError";
  }
}

// ------------------------------------------------------------------------------------------- lines

interface Lines {
  lines: string[];
  /** True when the text ends with "\n" (or is empty). */
  eol: boolean;
}

function splitLines(text: string): Lines {
  if (text === "") return { lines: [], eol: true };
  const eol = text.endsWith("\n");
  const lines = (eol ? text.slice(0, -1) : text).split("\n");
  return { lines, eol };
}

function joinLines(l: Lines): string {
  if (!l.lines.length) return "";
  return l.lines.join("\n") + (l.eol ? "\n" : "");
}

// -------------------------------------------------------------------------------------- Myers diff

type Edit = { op: LineOp; a: number; b: number };

/** Shortest edit script between two line arrays (Myers 1986, linear-space trace kept per d). */
export function diffLines(a: readonly string[], b: readonly string[]): Edit[] {
  const n = a.length;
  const m = b.length;
  // trim common prefix/suffix: most patches touch a few lines of a big file
  let pre = 0;
  while (pre < n && pre < m && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < n - pre && suf < m - pre && a[n - 1 - suf] === b[m - 1 - suf]) suf++;
  const A = a.slice(pre, n - suf);
  const B = b.slice(pre, m - suf);
  const N = A.length;
  const M = B.length;
  const max = N + M;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = N === 0 && M === 0;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= N && y >= M) {
        found = true;
        break;
      }
    }
  }
  trace.push(v.slice());
  // walk back
  const mid: Edit[] = [];
  let x = N;
  let y = M;
  for (let d = trace.length - 2; d >= 0 && (x > 0 || y > 0); d--) {
    const vd = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && vd[off + k - 1]! < vd[off + k + 1]!) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : vd[off + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      mid.push({ op: " ", a: x, b: y });
    }
    if (d === 0) break;
    if (x === prevX) {
      y--;
      mid.push({ op: "+", a: x, b: y });
    } else {
      x--;
      mid.push({ op: "-", a: x, b: y });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    mid.push({ op: " ", a: x, b: y });
  }
  mid.reverse();
  const out: Edit[] = [];
  for (let i = 0; i < pre; i++) out.push({ op: " ", a: i, b: i });
  for (const e of mid) out.push({ op: e.op, a: e.a + pre, b: e.b + pre });
  for (let i = 0; i < suf; i++) out.push({ op: " ", a: n - suf + i, b: m - suf + i });
  return out;
}

// ------------------------------------------------------------------------------------------ create

/** Unified diff of one file, `git diff` style (a/ b/ prefixes). Empty string when nothing changed. */
export function createUnifiedDiff(path: string, before: string, after: string, context = 3): string {
  if (before === after) return "";
  const A = splitLines(before);
  const B = splitLines(after);
  // an EOL change on the last line shows as a change of that line
  const edits = diffLines(A.lines, B.lines);
  const lastA = A.lines.length - 1;
  const lastB = B.lines.length - 1;
  // A last line without "\n" can only stay context when it is also the other side's last line without "\n";
  // otherwise its line ending changes, which a unified diff shows as a remove + add of that line
  const needsSplit = (e: Edit) =>
    e.op === " " && ((e.a === lastA && !A.eol) || (e.b === lastB && !B.eol)) && !(e.a === lastA && !A.eol && e.b === lastB && !B.eol);
  for (let i = edits.findIndex(needsSplit); i !== -1; i = edits.findIndex(needsSplit)) {
    const e = edits[i]!;
    edits.splice(i, 1, { op: "-", a: e.a, b: e.b }, { op: "+", a: e.a + 1, b: e.b });
  }
  const changed = edits.map((e, i) => (e.op !== " " ? i : -1)).filter((i) => i !== -1);
  if (!changed.length) return "";
  // group change indexes into hunks with `context` lines around
  const groups: [number, number][] = [];
  for (const i of changed) {
    const lo = Math.max(0, i - context);
    const hi = Math.min(edits.length - 1, i + context);
    const g = groups[groups.length - 1];
    if (g && lo <= g[1] + 1) g[1] = Math.max(g[1], hi);
    else groups.push([lo, hi]);
  }
  const out = [`--- ${before === "" ? "/dev/null" : `a/${path}`}`, `+++ ${after === "" ? "/dev/null" : `b/${path}`}`];
  for (const [lo, hi] of groups) {
    const slice = edits.slice(lo, hi + 1);
    const oldLines = slice.filter((e) => e.op !== "+").length;
    const newLines = slice.filter((e) => e.op !== "-").length;
    const first = slice[0]!;
    const oldStart = oldLines ? first.a + 1 : first.a;
    const newStart = newLines ? first.b + 1 : first.b;
    out.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
    for (const e of slice) {
      const text = e.op === "+" ? B.lines[e.b]! : A.lines[e.a]!;
      out.push(`${e.op}${text}`);
      const noEol = e.op === "+" ? e.b === lastB && !B.eol : e.a === lastA && !A.eol;
      if (noEol) out.push("\\ No newline at end of file");
    }
  }
  return out.join("\n") + "\n";
}

// ------------------------------------------------------------------------------------------- parse

function stripPath(raw: string): string | null {
  const p = raw.split("\t")[0]!.trim();
  if (p === "/dev/null") return null;
  const unq = p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p;
  return unq.replace(/^[ab]\//, "");
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parse one or more file diffs. Accepts `git diff` output (diff --git / index lines are skipped) and plain `diff -u`. */
export function parseUnifiedDiff(text: string): FilePatch[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const files: FilePatch[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.startsWith("--- ")) {
      i++;
      continue;
    }
    const next = lines[i + 1];
    if (next === undefined || !next.startsWith("+++ ")) throw new PatchError(`'---' header without '+++' at line ${i + 1}`);
    const fp: FilePatch = { oldPath: stripPath(line.slice(4)), newPath: stripPath(next.slice(4)), hunks: [] };
    if (fp.oldPath === null && fp.newPath === null) throw new PatchError("both sides are /dev/null");
    i += 2;
    while (i < lines.length && HUNK.test(lines[i]!)) {
      const m = HUNK.exec(lines[i]!)!;
      const h: Hunk = {
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
      };
      i++;
      let seenOld = 0;
      let seenNew = 0;
      while (i < lines.length && (seenOld < h.oldLines || seenNew < h.newLines || lines[i]!.startsWith("\\"))) {
        const l = lines[i]!;
        if (l.startsWith("\\")) {
          const last = h.lines[h.lines.length - 1];
          if (!last) throw new PatchError("'\\ No newline' before any line", fp.newPath ?? fp.oldPath ?? undefined);
          if (last.op !== "+") h.oldNoEol = true;
          if (last.op !== "-") h.newNoEol = true;
          i++;
          continue;
        }
        // models often drop the single space of an empty context line
        const op = (l === "" ? " " : l[0]) as string;
        if (op !== " " && op !== "-" && op !== "+") break;
        h.lines.push({ op: op as LineOp, text: l.slice(1) });
        if (op !== "+") seenOld++;
        if (op !== "-") seenNew++;
        i++;
      }
      if (seenOld !== h.oldLines || seenNew !== h.newLines) {
        throw new PatchError(
          `hunk header says -${h.oldLines} +${h.newLines} lines but the body has -${seenOld} +${seenNew}`,
          fp.newPath ?? fp.oldPath ?? undefined,
          fp.hunks.length,
        );
      }
      fp.hunks.push(h);
    }
    if (!fp.hunks.length) throw new PatchError("file header without hunks", fp.newPath ?? fp.oldPath ?? undefined);
    files.push(fp);
  }
  if (!files.length) throw new PatchError("no file diffs found (expected '--- a/path' / '+++ b/path' / '@@' lines)");
  return files;
}

// ------------------------------------------------------------------------------------------- apply

export interface ApplyResult {
  text: string;
  /** Per hunk: how many lines it had to move from its stated position (0 = exact). */
  offsets: number[];
}

/** How far from the stated line a hunk may be found. Keeps a stale patch from landing on a lookalike block. */
const MAX_OFFSET = 200;

function matchesAt(lines: string[], at: number, old: string[]): boolean {
  if (at < 0 || at + old.length > lines.length) return false;
  for (let j = 0; j < old.length; j++) if (lines[at + j] !== old[j]) return false;
  return true;
}

/** Apply one file's hunks to its text. Throws PatchError on any mismatch (drift). */
export function applyFilePatch(original: string, patch: FilePatch): ApplyResult {
  const name = patch.newPath ?? patch.oldPath ?? undefined;
  const src = splitLines(original);
  const lines = [...src.lines];
  let eol = src.eol;
  if (patch.oldPath === null && original !== "") throw new PatchError("patch creates a file that already exists", name);
  const offsets: number[] = [];
  let delta = 0; // lines added minus removed by earlier hunks
  let floor = 0; // hunks must apply in order, never overlapping
  patch.hunks.forEach((h, idx) => {
    const old = h.lines.filter((l) => l.op !== "+").map((l) => l.text);
    const neu = h.lines.filter((l) => l.op !== "-").map((l) => l.text);
    const stated = (h.oldLines === 0 ? h.oldStart : h.oldStart - 1) + delta;
    let at = -1;
    if (matchesAt(lines, stated, old) && stated >= floor) at = stated;
    else {
      const hits: number[] = [];
      for (let d = 1; d <= MAX_OFFSET; d++) {
        for (const c of [stated - d, stated + d]) if (c >= floor && matchesAt(lines, c, old)) hits.push(c);
      }
      if (!old.length) throw new PatchError(`pure insertion at line ${h.oldStart} does not fit the file (${lines.length} lines)`, name, idx);
      if (hits.length === 0) {
        const want = old.find((l) => l.trim()) ?? old[0] ?? "";
        throw new PatchError(`context does not match the file near line ${h.oldStart} (first expected line: ${JSON.stringify(want.slice(0, 120))})`, name, idx);
      }
      const nearest = Math.min(...hits.map((c) => Math.abs(c - stated)));
      const best = hits.filter((c) => Math.abs(c - stated) === nearest);
      if (best.length > 1) throw new PatchError(`context matches at ${best.length} places equally near line ${h.oldStart}; add more context`, name, idx);
      at = best[0]!;
    }
    if (at > lines.length) throw new PatchError(`line ${h.oldStart} is past the end of the file`, name, idx);
    offsets.push(at - stated);
    lines.splice(at, old.length, ...neu);
    const touchesEnd = at + neu.length === lines.length;
    if (touchesEnd && h.newNoEol) eol = false;
    else if (touchesEnd && h.oldNoEol && !h.newNoEol) eol = true;
    delta += neu.length - old.length + (at - stated);
    floor = at + neu.length;
  });
  if (patch.newPath === null) {
    if (lines.length) throw new PatchError("delete patch leaves lines behind", name);
    return { text: "", offsets };
  }
  return { text: joinLines({ lines, eol: lines.length ? eol : true }), offsets };
}

/** Apply minimal edits (offsets into `text`). Edits must not overlap. */
export function applyEdits(text: string, edits: readonly { start: number; end: number; replacement: string }[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]!;
    if (e.start < 0 || e.end > text.length || e.start > e.end) throw new PatchError(`edit ${e.start}-${e.end} is outside the text (${text.length})`);
    const prev = sorted[i - 1];
    if (prev && e.start < prev.end) {
      // the same edit from two findings (an id reported by two detectors) is fine
      if (e.start === prev.start && e.end === prev.end && e.replacement === prev.replacement) continue;
      throw new PatchError(`edits overlap at ${e.start}`);
    }
  }
  let out = "";
  let cursor = 0;
  let last: { start: number; end: number; replacement: string } | undefined;
  for (const e of sorted) {
    if (last && e.start === last.start && e.end === last.end && e.replacement === last.replacement) continue;
    out += text.slice(cursor, e.start) + e.replacement;
    cursor = e.end;
    last = e;
  }
  return out + text.slice(cursor);
}
