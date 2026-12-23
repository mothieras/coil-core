import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { Agent } from "../src/core/agent/agent.js";
import { createAppContext } from "../src/core/app/context.js";
import { autoCompactIfNeeded, forceCompact } from "../src/core/context/compact.js";
import { agentLoop } from "../src/core/loop/loop.js";
import {
  createPiAiProvider,
  ProviderRequestError,
  textGenerator,
  type Provider,
} from "../src/core/providers/index.js";
import { benchmarkEnvironment } from "./helpers/benchmark.js";
import {
  fakeProvider,
  testModel,
  textMessage,
  toolCall,
  toolCallMessage,
  userMessage,
} from "./helpers/pi.js";

const early = "禁止改写原始样本";
const prior = "已验收批次 Q71";
const middle = "索引版本 IDX42";
const late = "下一步复核 R93";
const facts = [early, prior, middle, late];

function batch(...pairs: [string, string][]): Message[] {
  return [
    toolCallMessage(pairs.map(([id]) => toolCall("read_file", { path: id }, id))),
    ...pairs.map(([id, text]): ToolResultMessage => ({
      role: "toolResult",
      toolCallId: id,
      toolName: "read_file",
      isError: false,
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    })),
  ];
}
const fixtures = {
  chinese: Array.from({ length: 30 }, (_, i) => [
    userMessage(`第${i}轮，检查归档。` + "保留原有记录并核对差异。".repeat(280)),
    textMessage("已核对归档，等待下一步。".repeat(280) + (i === 16 ? middle : "")),
  ]).flat(),
  code: [
    textMessage(
      "export function check(i:number){return i+1;}\n".repeat(700) +
        "// " +
        middle +
        "\n" +
        "const next = check(1);\n".repeat(1200),
    ),
  ],
  huge_result: batch(
    ["large-a", "log line\n".repeat(12500)],
    ["manifest", middle],
    ["large-b", "log line\n".repeat(12500)],
  ),
  tool_pairs: [
    textMessage("earlier".repeat(3600)),
    ...batch(["history", middle]),
    textMessage("older".repeat(5000)),
    ...batch(["recent-a", "first result"], ["recent-b", "second result"]),
  ],
  // The raw budget would split the batch between its two results.
  emergency: batch(["boundary-a", middle + "x".repeat(15000)], ["boundary-b", "y".repeat(14000)]),
  unusable: [textMessage("input".repeat(3600) + middle + "tail".repeat(4500))],
};
type Fixture = keyof typeof fixtures;

function exceedsBudget(
  maxTokens: number | undefined,
  model: Provider["model"],
  inputTokens: number,
) {
  return (
    maxTokens === undefined ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > model.maxTokens ||
    maxTokens + inputTokens > model.contextWindow
  );
}

// A pair may be wholly summarized or wholly raw. Dropping both sides must also fail.
function checkPairs(original: Message[], prompt: string, raw: Message[]) {
  const ids = original.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : []));
  const calls = raw.flatMap((m) =>
    m.role === "assistant" ? m.content.flatMap((b) => (b.type === "toolCall" ? [b.id] : [])) : [],
  );
  const results = raw.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : []));
  const orphans = ids.filter((id) => {
    const counts = [
      prompt.split(`- id: ${id}\n`).length - 1,
      prompt.split(`- tool_call_id: ${id}\n`).length - 1,
      calls.filter((call) => call === id).length,
      results.filter((result) => result === id).length,
    ];
    return !isDeepStrictEqual(counts, [1, 1, 0, 0]) && !isDeepStrictEqual(counts, [0, 0, 1, 1]);
  });
  return { pairs: ids.length, orphans: orphans.length };
}

async function compaction(name: Fixture, invalid?: "empty" | "length") {
  const model = { ...testModel(), maxTokens: 1024 };
  if (name === "code") model.contextWindow = 15600;
  const messages: Message[] = [userMessage(early), textMessage("历史记录")];
  let prompt = "";
  let calls = 0;
  let over = 0;
  let mainCalls = 0;
  const provider = fakeProvider(
    (request, call) => {
      calls++;
      const first = request.messages[0];
      assert.ok(first?.role === "user" && typeof first.content === "string");
      if (first.content.startsWith("Summarize this conversation")) {
        prompt = first.content;
        assert.ok(prompt.length <= 80_000);
        const estimate = Math.ceil(prompt.length / 4);
        if (exceedsBudget(call.options?.maxTokens, call.model, estimate)) over++;
        if (calls === 1) return textMessage(prior);
        if (name === "code") {
          const remaining = model.contextWindow - estimate;
          assert.ok(remaining > 0 && remaining < model.maxTokens);
          assert.equal(call.options?.maxTokens, remaining);
        }
        return invalid === "empty"
          ? textMessage("  \n")
          : invalid === "length"
            ? textMessage("partial", "length")
            : textMessage("新摘要");
      }
      const size =
        Math.ceil(JSON.stringify(request.messages).length / 4) +
        Math.ceil(JSON.stringify({ system: request.system, tools: request.tools }).length / 4);
      if (exceedsBudget(call.options?.maxTokens, call.model, size)) over++;
      if (++mainCalls === 1) throw new ProviderRequestError("prompt too long", { status: 400 });
      assert.match(first.content, /context overflow recovery/);
      return textMessage("done");
    },
    { model },
  );
  const generate = textGenerator(provider);
  // Produce a genuine previous summary, then score only the next compaction.
  assert.equal(await forceCompact(messages, workspaceRoot, "seed", generate), true);
  assert.equal(calls, 1);
  prompt = "";
  messages.push(...structuredClone(fixtures[name]), userMessage(late));
  const original = structuredClone(messages);
  let compacted: boolean;
  if (name === "emergency") {
    const result = await agentLoop(new Agent({ ...agentOptions, provider, messages }));
    assert.equal(result.stopReason, "stop");
    assert.equal(mainCalls, 2);
    assert.equal(messages.at(-1)?.role, "assistant");
    messages.pop();
    compacted = true;
  } else if (name === "chinese") {
    compacted = await autoCompactIfNeeded(messages, workspaceRoot, undefined, generate);
  } else {
    compacted = await forceCompact(messages, workspaceRoot, name, generate);
  }
  assert.equal(calls, 2 + mainCalls);
  assert.ok(prompt.length > 0);
  // Neither the generated summary nor the archived transcript counts as an input hit.
  const raw = compacted ? messages.slice(1) : messages;
  const rawText = JSON.stringify(raw);
  const input = facts.filter((f) => prompt.includes(f)).length;
  const rawOnly = facts.filter((f) => !prompt.includes(f) && rawText.includes(f)).length;
  const pinned = prompt.split("# Conversation Transcript Segment")[0]!;
  assert.ok(pinned.includes(early) && pinned.includes(prior));
  if (!invalid) {
    assert.ok(compacted);
    assert.match(JSON.stringify(messages[0]), /新摘要/);
    assert.deepEqual(raw, original.slice(original.length - raw.length));
    if (name === "huge_result") assert.match(prompt, /truncated \d+ chars/);
    if (name === "emergency") assert.equal(raw.length, 0);
    if (name === "tool_pairs") assert.equal(raw.filter((m) => m.role === "toolResult").length, 2);
  }
  return {
    fixture: invalid ?? name,
    input,
    rawOnly,
    anchors: facts.length,
    ...checkPairs(original, prompt, raw),
    invalid: Number(!!invalid),
    overwritten: Number(!!invalid && (compacted || !isDeepStrictEqual(messages, original))),
    over,
    calls,
  };
}

const main = "main/8000";
const plans = {
  rate_limit: { requests: [main, main], delays: [7000] },
  transport_after_200: { requests: [main, main], delays: [500] },
  overloaded: { requests: [main, main, main, "small/512", "small/512"], delays: [500, 1000, 2000] },
  length_after_429: { requests: [main, main, "main/12000"], delays: [500] },
};
type Plan = keyof typeof plans;

async function recovery(plan: Plan, channel: "return-error" | "direct-reject") {
  const requests: string[] = [];
  const delays: number[] = [];
  let over = 0;
  const adapter = createPiAiProvider({
    model: { ...testModel("main"), maxTokens: 12000 },
    fetch: async () =>
      new Response(
        null,
        plan === "overloaded" ? { status: 529 } : { status: 429, headers: { "Retry-After": "7" } },
      ),
    async complete(model, context, options) {
      assert.equal(options?.maxRetries, 0);
      const size =
        Math.ceil(JSON.stringify(context.messages).length / 4) +
        Math.ceil(
          JSON.stringify({ system: context.systemPrompt, tools: context.tools }).length / 4,
        );
      if (exceedsBudget(options.maxTokens, model, size)) over++;
      requests.push(`${model.id}/${options.maxTokens}`);
      const n = requests.length;
      assert.equal(context.messages.length, 1);
      // length is a successful (truncated) reply in both channels, following an actual error.
      if ((plan === "length_after_429" && n === 2) || (plan === "overloaded" && n === 4))
        return textMessage("partial", "length");
      if (n > (plan === "overloaded" ? 3 : 1)) return textMessage("done");

      let message: string;
      let cause: Error;
      if (plan === "rate_limit") {
        await options.fetch!("https://example.invalid");
        message = "rate limited";
        cause = new Error(message);
      } else if (plan === "overloaded") {
        message = "server busy";
        cause = Object.assign(new Error(message), { status: 529 });
        if (channel === "return-error") await options.fetch!("https://example.invalid");
      } else {
        // Successful response metadata must not override a later HTTP or network failure.
        await options.onResponse!({ status: 200, headers: { "retry-after": "99" } }, model);
        const network = plan === "transport_after_200";
        message = network ? "socket hang up" : "429 upstream";
        cause = Object.assign(
          new Error("stream failed"),
          network ? { code: "ECONNRESET" } : { status: 429 },
        );
      }
      if (channel === "direct-reject") throw cause;
      return { ...textMessage("", "error"), errorMessage: message };
    },
  });
  const provider: Provider = {
    ...adapter,
    fallbackModel: { ...testModel("small"), maxTokens: 512 },
    async generate(...args) {
      try {
        return await adapter.generate(...args);
      } catch (error) {
        assert.ok(error instanceof ProviderRequestError);
        assert.equal(
          error.status,
          plan === "transport_after_200" ? undefined : plan === "overloaded" ? 529 : 429,
        );
        assert.equal(error.headers?.get("retry-after") ?? null, plan === "rate_limit" ? "7" : null);
        if (channel === "direct-reject") assert.ok(error.cause instanceof Error);
        throw error;
      }
    },
  };
  const agent = new Agent({ ...agentOptions, provider, messages: [userMessage("hello")] });
  // Measure the timer requested by the real loop, not scheduler latency. No SDK or network waits.
  const schedule = globalThis.setTimeout;
  try {
    mock.method(Math, "random", () => 0);
    mock.method(globalThis, "setTimeout", (callback: () => void, ms: number) => {
      delays.push(ms);
      return schedule(callback, 0);
    });
    const result = await agentLoop(agent);
    assert.equal(result.stopReason, "stop");
    assert.deepEqual(result.content, [{ type: "text", text: "done" }]);
    assert.equal(agent.messages.length, 2);
  } finally {
    mock.restoreAll();
  }
  return { requests, delays, over };
}

async function evaluate() {
  const rows: Awaited<ReturnType<typeof compaction>>[] = [];
  for (const name of Object.keys(fixtures) as Fixture[]) {
    if (name === "unusable") {
      rows.push(await compaction(name, "empty"), await compaction(name, "length"));
    } else rows.push(await compaction(name));
  }
  console.table(rows);
  const sum = (key: Exclude<keyof (typeof rows)[number], "fixture">) =>
    rows.reduce((n, row) => n + row[key], 0);
  const traces = [];
  for (const plan of Object.keys(plans) as Plan[]) {
    const a = await recovery(plan, "return-error");
    const b = await recovery(plan, "direct-reject");
    // Agreement alone is insufficient if both channels made the same wrong choice.
    for (const { requests, delays } of [a, b])
      assert.deepEqual({ requests, delays }, plans[plan], plan);
    traces.push({
      plan,
      requests: a.requests.join(" → "),
      delay_ms: a.delays.join(", "),
      sameDecision: isDeepStrictEqual(a.requests, b.requests),
      sameDelay: isDeepStrictEqual(a.delays, b.delays),
      over: a.over + b.over,
      calls: a.requests.length + b.requests.length,
    });
  }
  console.table(traces);
  const metrics = {
    anchors: [sum("input") + sum("rawOnly"), sum("anchors")],
    orphanPairs: [sum("orphans"), sum("pairs")],
    invalidOverwrite: [sum("overwritten"), sum("invalid")],
    compactionOverBudget: [sum("over"), sum("calls")],
    providerOverBudget: [
      traces.reduce((n, t) => n + t.over, 0),
      traces.reduce((n, t) => n + t.calls, 0),
    ],
    sameDecision: [traces.filter((t) => t.sameDecision).length, traces.length],
    sameDelay: [traces.filter((t) => t.sameDelay).length, traces.length],
  } as const;
  console.table(
    Object.entries(metrics).map(([metric, [count, total]]) => ({
      metric,
      count,
      total,
      percent: (100 * count) / total,
    })),
  );
  for (const [name, [count, total]] of Object.entries(metrics)) {
    assert.ok(total > 0, name);
    assert.equal(count, name === "anchors" || name.startsWith("same") ? total : 0, name);
  }
}

console.log(benchmarkEnvironment());
const workspaceRoot = await fs.mkdtemp(path.resolve(".coil-contracts-"));
const app = createAppContext(workspaceRoot);
const agentOptions = {
  workspaceRoot,
  toolRuntime: app.toolRuntime,
  allowedTools: [],
  system: "Offline contract evaluation.",
};
try {
  await evaluate();
} finally {
  await app.agentRuntime.close();
  await app.closeToolProviders();
  await fs.rm(workspaceRoot, { recursive: true, force: true });
}
