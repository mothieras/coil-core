import { randomUUID } from "node:crypto";
import { throwIfAborted } from "../loop/cancellation.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ImageContent,
  Message,
  TextContent,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai";
import { textGenerator, type TextGenerator } from "../providers/index.js";
import { transcriptStatePath } from "../state/paths.js";

const KEEP_RECENT_TOOL_RESULTS = 8;
const PRESERVE_RESULT_TOOLS = new Set<string>(["read_file"]);
const MICRO_COMPACT_THRESHOLD = 30_000;
// Exported so the TUI can show "distance to auto-compact" next to real usage.
export const AUTO_COMPACT_TOKEN_THRESHOLD = 50_000;
const AUTO_COMPACT_THRESHOLD = AUTO_COMPACT_TOKEN_THRESHOLD;
const SUMMARY_INPUT_CHAR_LIMIT = 80_000;
const RECENT_RAW_CHAR_LIMIT = 24_000;
const TOOL_RESULT_CHAR_LIMIT = 8_000;

export type ForceCompactResult = {
  compacted: boolean;
  transcriptPath?: string | undefined;
};

// Real context size reported by the provider: baseTokens covers
// messages[0..coveredCount-1]; anything appended after coveredCount is
// estimated heuristically until the next response refreshes the tracker.
export type ContextSizeTracker = {
  baseTokens: number;
  coveredCount: number;
};

export function trackerFromUsage(usage: Usage, coveredCount: number): ContextSizeTracker {
  return {
    baseTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
    coveredCount,
  };
}

export function contextTokens(messages: Message[], tracker?: ContextSizeTracker): number {
  if (tracker && tracker.coveredCount <= messages.length) {
    return tracker.baseTokens + estimateTokens(messages.slice(tracker.coveredCount));
  }
  return estimateTokens(messages);
}

export function microCompact(messages: Message[], tracker?: ContextSizeTracker): boolean {
  if (contextTokens(messages, tracker) <= MICRO_COMPACT_THRESHOLD) return false;

  const located = messages.filter(
    (message): message is ToolResultMessage => message.role === "toolResult",
  );
  if (located.length <= KEEP_RECENT_TOOL_RESULTS) return false;

  let clearedAny = false;
  const toClear = located.slice(0, located.length - KEEP_RECENT_TOOL_RESULTS);
  for (const message of toClear) {
    if (PRESERVE_RESULT_TOOLS.has(message.toolName)) continue;
    const text = textOf(message.content);
    if (text.length <= 100) continue;

    message.content = [
      {
        type: "text",
        text: [
          "[Previous tool result compacted]",
          `tool: ${message.toolName}`,
          `original_chars: ${text.length}`,
        ].join("\n"),
      },
    ];
    clearedAny = true;
  }
  return clearedAny;
}

function textOf(content: (TextContent | ImageContent)[]): string {
  return content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function estimateTokens(messages: Message[]): number {
  return Math.ceil(JSON.stringify(messages).length / 4);
}

async function saveTranscript(messages: Message[], workspaceRoot: string): Promise<string> {
  const dir = transcriptStatePath(workspaceRoot);
  await mkdir(dir, { recursive: true });

  const transcriptPath = join(dir, `transcript_${Date.now()}_${randomUUID()}.jsonl`);
  const lines = messages.map((msg) => JSON.stringify(msg));
  await writeFile(transcriptPath, `${lines.join("\n")}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });

  return transcriptPath;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n...[truncated ${omitted} chars]`;
}

function fenced(label: string, value: unknown, maxChars = TOOL_RESULT_CHAR_LIMIT): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return `\n\`\`\`${label}\n${truncateText(text, maxChars)}\n\`\`\`\n`;
}

function messageToMarkdown(message: Message, index: number): string {
  const header = `## Message ${index + 1}: ${message.role}`;

  if (message.role === "user") {
    if (typeof message.content === "string") {
      return `${header}\n\n${message.content}`;
    }
    return `${header}\n\n${message.content
      .map((block, blockIndex) =>
        block.type === "text"
          ? `### Text ${blockIndex + 1}\n\n${block.text}`
          : `### Image ${blockIndex + 1}: ${block.mimeType}`,
      )
      .join("\n")}`;
  }

  if (message.role === "system") {
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content.map((block) => block.text).join("\n");
    return `${header}\n\n${text}`;
  }

  if (message.role === "assistant") {
    const sections = message.content.map((block, blockIndex) => {
      if (block.type === "text") {
        return `### Text ${blockIndex + 1}\n\n${block.text}`;
      }
      if (block.type === "thinking") {
        return `### Thinking ${blockIndex + 1}\n\n${block.thinking}`;
      }
      return [
        `### Tool Call ${blockIndex + 1}`,
        `- id: ${block.id}`,
        `- name: ${block.name}`,
        `- input:${fenced("json", block.arguments)}`,
      ].join("\n");
    });
    return `${header}\n\n${sections.join("\n")}`;
  }

  return [
    header,
    `### Tool Result`,
    `- tool_call_id: ${message.toolCallId}`,
    `- tool: ${message.toolName}`,
    `- is_error: ${message.isError}`,
    `- content:${fenced("text", textOf(message.content))}`,
  ].join("\n");
}

const GOAL = "Initial goal and constraints:\n";
const PREVIOUS = "\nPrevious summary:\n";
const SUMMARY = "Continue from this compressed state:\n\n";

function bounded(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "\n[… omitted, see transcript …]\n";
  const half = Math.floor((limit - marker.length) / 2);
  return text.slice(0, half) + marker + text.slice(-half);
}

/** Carry the original goal and only the latest summary across repeated compactions. */
function anchors(messages: Message[]): string {
  const first = messages.find((message) => message.role === "user");
  if (!first) return "";
  const text = typeof first.content === "string" ? first.content : textOf(first.content);
  if (!text.startsWith("[Conversation compressed]")) return GOAL + bounded(text, 4000);
  const [header, summary] = text.split(SUMMARY, 2);
  const goal = header?.split(GOAL)[1]?.split(PREVIOUS)[0]?.trim();
  return (goal ? GOAL + bounded(goal, 4000) : "") + PREVIOUS + bounded(summary ?? text, 8000);
}

export function splitMessagesForAutoCompact(
  messages: Message[],
  recentRawCharLimit: number,
): {
  oldMessages: Message[];
  recentMessages: Message[];
} {
  let start = messages.length;
  let total = 0;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;

    const msgText = JSON.stringify(msg);
    if (start < messages.length && total + msgText.length > recentRawCharLimit) {
      break;
    }

    start = i;
    total += msgText.length;
    if (total >= recentRawCharLimit) break;
  }

  while (start > 0 && messages[start]?.role === "toolResult") {
    start -= 1;
  }

  return {
    oldMessages: messages.slice(0, start),
    recentMessages: messages.slice(start),
  };
}

function formatMessagesForSummary(messages: Message[], pinned: string): string {
  let available = SUMMARY_INPUT_CHAR_LIMIT - pinned.length - 1000;
  const parts: string[] = [];
  for (let i = messages.length - 1; i >= 0 && available > 100; i--) {
    const text = bounded(messageToMarkdown(messages[i]!, i), available - 1);
    parts.push(text);
    available -= text.length + 1;
  }
  return [
    pinned,
    "# Conversation Transcript Segment",
    "Some history may be omitted. Preserve constraints, task state, paths, decisions, failures and next steps.",
    ...parts.reverse(),
  ].join("\n");
}

async function summarizeConversation(
  summaryInput: string,
  generate: TextGenerator,
  signal?: AbortSignal,
): Promise<string> {
  const { text, stopReason } = await generate(
    [
      "Summarize this conversation for continuity.",
      "Include:",
      "1. What was accomplished.",
      "2. Current state.",
      "3. Key decisions and constraints.",
      "4. Open tasks and exact next steps.",
      "Be concise, but preserve critical implementation details.",
      "",
      summaryInput,
    ].join("\n"),
    { maxTokens: 2000, signal },
  );

  return stopReason !== undefined && stopReason !== "stop" ? "" : text.trim();
}

async function compactMessagesWithResult(
  messages: Message[],
  reason: string,
  workspaceRoot = process.cwd(),
  generate?: TextGenerator,
  signal?: AbortSignal,
): Promise<ForceCompactResult> {
  throwIfAborted(signal);
  const original = messages.slice();
  const transcriptPath = await saveTranscript(messages, workspaceRoot);
  throwIfAborted(signal);
  const { oldMessages, recentMessages } = splitMessagesForAutoCompact(
    messages,
    RECENT_RAW_CHAR_LIMIT,
  );
  // If one message or its tool batch exceeds the raw budget, summarize
  // that batch too. Never leave a detached tool result in the active window.
  const keepRecent =
    oldMessages.length > 0 && JSON.stringify(recentMessages).length <= RECENT_RAW_CHAR_LIMIT;
  const messagesToSummarize = keepRecent ? oldMessages : messages;
  const messagesToPreserve = keepRecent ? recentMessages : [];
  const pinned = anchors(messagesToSummarize);
  const summaryInput = formatMessagesForSummary(messagesToSummarize, pinned);
  const summary = await summarizeConversation(summaryInput, generate ?? textGenerator(), signal);
  throwIfAborted(signal);
  if (!summary) return { compacted: false, transcriptPath };
  if (
    messages.length !== original.length ||
    original.some((message, index) => messages[index] !== message)
  ) {
    throw new Error("Conversation changed during compaction");
  }

  messages.splice(
    0,
    messages.length,
    {
      role: "user",
      content: [
        "[Conversation compressed]",
        "",
        "Older conversation history was compacted to preserve context window space.",
        `Reason: ${reason}`,
        `Full transcript: ${transcriptPath}`,
        `Recent raw messages preserved after this summary: ${messagesToPreserve.length}`,
        "",
        pinned,
        SUMMARY.trimEnd(),
        "",
        summary,
      ].join("\n"),
      timestamp: Date.now(),
    },
    ...messagesToPreserve,
  );

  return { compacted: true, transcriptPath };
}

async function compactMessages(
  messages: Message[],
  reason: string,
  workspaceRoot = process.cwd(),
  generate?: TextGenerator,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await compactMessagesWithResult(messages, reason, workspaceRoot, generate, signal))
    .compacted;
}

export async function autoCompactIfNeeded(
  messages: Message[],
  workspaceRoot?: string,
  tracker?: ContextSizeTracker,
  generate?: TextGenerator,
  signal?: AbortSignal,
): Promise<boolean> {
  if (contextTokens(messages, tracker) <= AUTO_COMPACT_THRESHOLD) return false;

  return compactMessages(messages, "automatic token threshold", workspaceRoot, generate, signal);
}

export async function forceCompact(
  messages: Message[],
  workspaceRoot?: string,
  reason = "manual slash command",
  generate?: TextGenerator,
  signal?: AbortSignal,
): Promise<boolean> {
  if (messages.length === 0) return false;

  return compactMessages(messages, reason, workspaceRoot, generate, signal);
}

export async function forceCompactWithResult(
  messages: Message[],
  workspaceRoot?: string,
  reason = "manual slash command",
  generate?: TextGenerator,
  signal?: AbortSignal,
): Promise<ForceCompactResult> {
  if (messages.length === 0) return { compacted: false };

  return compactMessagesWithResult(messages, reason, workspaceRoot, generate, signal);
}
