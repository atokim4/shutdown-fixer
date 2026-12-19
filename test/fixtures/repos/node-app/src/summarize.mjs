// Sample code for the fixer's tests: a Claude call written for Opus 4.5, with plain fetch.
const BASE = process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";

export async function summarize(text) {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-opus-4-5",
      max_tokens: 256,
      temperature: 0.3,
      messages: [{ role: "user", content: `Summarize: ${text}` }],
    }),
  });
  if (!res.ok) throw new Error(`anthropic ${res.status}: ${await res.text()}`);
  const body = await res.json();
  return body.content[0].text;
}
