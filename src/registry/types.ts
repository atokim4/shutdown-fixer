export type Vendor = "openai" | "anthropic" | "salesforce" | "shopify";

/** What breaks, which also decides how the proof stub must behave. */
export type RuleKind =
  | "model-retired" // a model id that returns 404 after the date
  | "endpoint-retired" // a whole endpoint goes away
  | "param-rejected" // a request parameter the replacement model rejects (400)
  | "voice-unsupported" // a voice the replacement (Realtime) path does not have
  | "auth-flow-retired" // an OAuth grant / login call that stops working
  | "token-expiry"; // long-lived tokens become short-lived

export interface Source {
  /** Primary page where the fact was read. */
  url: string;
  /** Day the page was read (YYYY-MM-DD). Rules are only as fresh as this date. */
  fetched: string;
  /** Short quote or paraphrase of the line that carries the fact. */
  quote: string;
  /** "primary" = vendor docs/changelog read directly; "vendor-notice" = a partner/third-party restating it. */
  grade: "primary" | "vendor-notice";
}

/** What a request that hits the rule gets back after the shutdown. Drives the stub servers. */
export interface Failure {
  status: number;
  /** Vendor error code as it appears in the body (model_not_found, not_found_error, invalid_grant, ...). */
  code: string;
  /** True if the exact body text after shutdown is not published and the stub's text is our assumption. */
  assumedBody: boolean;
}

export interface Rule {
  id: string;
  vendor: Vendor;
  kind: RuleKind;
  title: string;
  /** First day the call fails (YYYY-MM-DD), or null when the vendor gave only a season. */
  shutdown: string | null;
  /** Human wording of the date when it is not a single day ("Summer '27", "delist Jan 1, 403 from Apr 1"). */
  dateNote?: string;
  /** Exact model ids / parameter names / voices this rule matches. */
  ids: readonly string[];
  /** What to use instead. For model rules this is a model id that a plain swap can use. */
  replacement: string | null;
  /** True when swapping the id (or dropping the param) is the whole fix. False = needs a code change a human should read. */
  swapIsEnough: boolean;
  /**
   * True when the replacement lives on a different API surface, so writing the new id into the old call makes a
   * call that is just as broken (tts-1 -> a Realtime model on /v1/audio/speech). Such ids are flagged, never swapped.
   */
  noIdSwap?: boolean;
  failure: Failure;
  source: Source;
  /** Extra caveat the PR body must carry (e.g. "gpt-transcribe has no verbose_json"). */
  caveat?: string;
}
