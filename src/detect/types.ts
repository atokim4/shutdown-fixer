export type EngineName = "llm-migration-studio" | "sf-auth-cutover" | "shopify-token-codemod" | "speech-bridge" | "own";

export type Confidence = "high" | "medium" | "low";

/** A minimal text edit in one file. Offsets are JS string (UTF-16) indexes into the file text. */
export interface Edit {
  start: number;
  end: number;
  replacement: string;
}

export interface Finding {
  ruleId: string;
  /** Repo-relative path with forward slashes. */
  file: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  /** The exact text that triggered the rule (a model id, a parameter name, a call). */
  match: string;
  /** The trimmed source line, for reports. */
  snippet: string;
  confidence: Confidence;
  /** Which detector produced it. When several agree, the first one wins and the rest go to `alsoFoundBy`. */
  engine: EngineName;
  engineRule?: string;
  alsoFoundBy?: EngineName[];
  /** A proposed minimal edit. Absent when the fix needs a human (or the agent) to write code. */
  edit?: Edit;
  note?: string;
}

/** An engine claim that the registry does not back (stale date, unverified rule). Reported, never patched. */
export interface Disagreement {
  engine: EngineName;
  engineRule: string;
  file: string;
  line: number;
  claim: string;
  reason: string;
}

export interface RepoFile {
  /** Repo-relative, forward slashes. */
  path: string;
  text: string;
}

export interface ScanReport {
  root: string;
  filesScanned: number;
  findings: Finding[];
  disagreements: Disagreement[];
  errors: { engine: EngineName; file?: string; error: string }[];
}
