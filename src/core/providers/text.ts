import { throwIfAborted } from "../loop/cancellation.js";
import type { Usage, AssistantMessage } from "@earendil-works/pi-ai";
import { createDefaultProvider } from "./pi.js";
import type { Provider } from "./types.js";

export type TextGenerator = (
  prompt: string,
  options?: { maxTokens?: number | undefined; signal?: AbortSignal | undefined },
) => Promise<{ text: string; usage: Usage; stopReason?: AssistantMessage["stopReason"] }>;

/** Single-turn text call shared by compaction, auto-title, and /ping. */
export function textGenerator(provider: Provider = createDefaultProvider()): TextGenerator {
  return async (prompt, options) => {
    throwIfAborted(options?.signal);
    const message = await provider.generate(
      provider.model,
      {
        messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
        tools: [],
      },
      {
        ...options,
        maxTokens: Math.min(
          options?.maxTokens ?? provider.model.maxTokens,
          provider.model.maxTokens,
          Math.max(1, provider.model.contextWindow - Math.ceil(prompt.length / 4)),
        ),
      },
    );
    throwIfAborted(options?.signal);
    const text = message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n\n");
    return { text, usage: message.usage, stopReason: message.stopReason };
  };
}
