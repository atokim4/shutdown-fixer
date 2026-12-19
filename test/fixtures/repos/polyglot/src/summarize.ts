import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic();

export async function summarize(text: string): Promise<string> {
  const msg = await client.messages.create({
    model: "claude-opus-4-5",
    max_tokens: 512,
    temperature: 0.2,
    messages: [{ role: "user", content: `Summarize:\n${text}` }],
  });
  const block = msg.content[0];
  return block && block.type === "text" ? block.text : "";
}
