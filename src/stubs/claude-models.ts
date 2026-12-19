/**
 * Which Claude models reject sampling parameters.
 * Source (read 2026-12-19): platform.claude.com/docs/en/about-claude/model-deprecations, "API parameter deprecations":
 * temperature/top_p/top_k are removed in API version 2026-10-21 (400 for every model); earlier API versions return
 * 400 when they are set to a non-default value on Claude 4.7 and later models.
 */

/** Claude 4.7+ and every model family introduced after 4.x (fable, mythos). Unknown shapes return false. */
export function rejectsSampling(model: string): boolean {
  const id = model.toLowerCase().replace(/^(?:anthropic[./]|claude\/)/, "").replace(/^(?:us|eu|apac|global)\.anthropic\./, "");
  if (/^claude-(?:fable|mythos)\b/.test(id)) return true;
  const m = /^claude-(?:opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:\b|-|@|$)/.exec(id);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = m[2] === undefined ? 0 : Number(m[2]);
  return major > 4 || (major === 4 && minor >= 7);
}

/** anthropic-version header values sort as dates, so a string compare is a date compare. */
export function samplingRemovedForAll(apiVersion: string | null): boolean {
  return apiVersion !== null && apiVersion >= "2026-10-21";
}
