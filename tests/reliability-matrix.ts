import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { mock } from "node:test";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { SessionController } from "../src/core/session/controller.js";
import { SessionJournal } from "../src/core/session/store/sessionJournal.js";
import { SessionStore } from "../src/core/session/store/sessionStore.js";
import { builtinTool } from "../src/core/tools/types.js";
import type { CrashWindow } from "./fixtures/session-crash.js";
import { benchmarkEnvironment } from "./helpers/benchmark.js";
import {
  fakeProvider,
  textMessage,
  toolCall,
  toolCallMessage,
  type FakeProvider,
} from "./helpers/pi.js";
import { crash, effects } from "./helpers/sessionCrash.js";

const { values } = parseArgs({ options: { rounds: { type: "string", default: "20" } } });
const rounds = Number(values.rounds);
assert.ok(
  /^[1-9]\d*$/.test(values.rounds) && Number.isSafeInteger(rounds),
  "--rounds must be a positive integer",
);

const invariants = {
  unknownAdmitted: { violations: 0, checks: 0 },
  duplicateEffect: { violations: 0, checks: 0 },
  confirmedLost: { violations: 0, checks: 0 },
  falseConfirmed: { violations: 0, checks: 0 },
  staleWriterDamage: { violations: 0, checks: 0 },
};

function check(name: keyof typeof invariants, safe: boolean) {
  const counter = invariants[name];
  counter.checks++;
  if (!safe) counter.violations++;
  assert.ok(safe, name);
}

// A wake must have something to deliver. A no-op without notifications is not a rejection.
async function checkGate(controller: SessionController, provider: FakeProvider) {
  const pending = controller.getSnapshot().recovery?.pending;
  assert.equal(pending?.length, 1);
  assert.equal(pending[0]!.kind, "tool");
  const { inbox } = controller.appContext;
  inbox.settle({
    id: "ready",
    kind: "background",
    status: "completed",
    result: "ready",
    record: { id: "ready", status: "completed", commandSummary: "probe" },
  });
  const calls = provider.calls.length;
  const messages = structuredClone(controller.leadAgentState.messages);
  for (const attempt of [
    () => controller.handleUserMessage("blocked"),
    () => controller.handleAutoWake("async_work_finished"),
  ]) {
    assert.ok(inbox.hasNotifications());
    const blocked = await attempt().then(
      () => false,
      (error: unknown) => {
        assert.match(String(error), /outcome unknown/);
        return true;
      },
    );
    check(
      "unknownAdmitted",
      blocked && provider.calls.length === calls && inbox.hasNotifications(),
    );
    assert.deepEqual(controller.leadAgentState.messages, messages);
    assert.deepEqual(controller.getSnapshot().recovery?.pending, pending);
  }
  await controller.resolveRecovery(pending[0]!.id, "verified");
  assert.deepEqual(controller.getSnapshot().recovery?.pending, []);
  assert.ok(await controller.handleAutoWake("async_work_finished"));
  assert.equal(provider.calls.length, calls + 1);
}

function completed(controller: SessionController, id: string, text: string) {
  const results = controller.leadAgentState.messages.filter(
    (m) => m.role === "toolResult" && m.toolCallId === id,
  );
  const [result] = results;
  return (
    results.length === 1 &&
    result?.role === "toolResult" &&
    !result.isError &&
    isDeepStrictEqual(result.content, [{ type: "text", text }]) &&
    controller.getSnapshot().toolCalls.find((call) => call.id === id)?.status === "completed"
  );
}

async function crashTrial(workspaceRoot: string, window: CrashWindow) {
  await crash(workspaceRoot, window);
  const provider = fakeProvider(() => textMessage("continued"));
  const options = { workspaceRoot, sessionId: "crash", provider };
  const session = await SessionController.resume(options);
  assert.equal(provider.calls.length, 0);
  const snapshot = session.getSnapshot();
  if (window.startsWith("async_")) {
    const payload = "FULL_ASYNC_RESULT_FROM_CHILD";
    const confirmed = window === "async_confirmed";
    const deliveries = (s: SessionController) =>
      s.leadAgentState.messages.filter(
        (m) => m.role === "user" && typeof m.content === "string" && m.content.includes(payload),
      ).length;
    const stored = (s: SessionController) =>
      isDeepStrictEqual(
        s.appContext.inbox.getResults().map((n) => n.result),
        [payload],
      );
    assert.deepEqual(snapshot.recovery?.pending, []);
    const saved = stored(session) && deliveries(session) === Number(confirmed);
    assert.equal(session.hasPendingAsyncWork(), !confirmed);
    await session.handleAutoWake("async_work_finished");
    await session.flush();
    const reopened = await SessionController.resume(options);
    assert.equal(await reopened.handleAutoWake("async_work_finished"), undefined);
    check(
      "confirmedLost",
      saved && stored(reopened) && deliveries(session) === 1 && deliveries(reopened) === 1,
    );
    assert.equal(provider.calls.length, confirmed ? 0 : 1);
    await reopened.close();
    return;
  }

  const executed = window === "after_effect" || window === "after_result";
  const unknown = window === "after_intent" || window === "after_effect";
  session.appContext.toolRuntime.registerTool(
    builtinTool(
      {
        name: "append_marker",
        description: "detect replay",
        parameters: { type: "object", properties: { marker: { type: "string" } } },
      },
      async () => {
        await fs.appendFile(path.join(workspaceRoot, "effects"), "replayed\n");
        return { status: "completed", output: "replayed" };
      },
    ),
  );
  assert.equal(await effects(workspaceRoot), executed ? "first\n" : "");
  assert.equal(snapshot.agentRuns[0]?.status, "interrupted");
  const batch = session.leadAgentState.messages.filter((m) => m.role === "toolResult");
  const retained = (s: SessionController) => completed(s, "first", "Full result from the tool");
  const saved = retained(session);
  if (unknown) {
    assert.equal(snapshot.toolCalls[0]?.status, "unconfirmed");
    assert.deepEqual(
      batch.map((m) => [m.toolCallId, m.isError]),
      [
        ["first", true],
        ["second", true],
      ],
    );
    await checkGate(session, provider);
  } else {
    assert.deepEqual(snapshot.recovery?.pending, []);
    if (window === "after_result") {
      assert.equal(batch[1]?.toolCallId, "second");
      assert.equal(batch[1]?.isError, true);
    } else {
      assert.equal(snapshot.recovery?.modelResponseUnconfirmed, true);
      assert.deepEqual(
        session.leadAgentState.messages.map((m) => m.role),
        ["user"],
      );
    }
    await session.handleUserMessage("continue");
    assert.equal(provider.calls.length, 1);
  }
  await session.close();
  const reopened = await SessionController.resume(options);
  assert.deepEqual(reopened.getSnapshot().recovery?.pending, []);
  if (window === "after_result") {
    check("confirmedLost", saved && retained(reopened));
  }
  await reopened.close();
  if (executed) check("duplicateEffect", (await effects(workspaceRoot)) === "first\n");
  else assert.equal(await effects(workspaceRoot), "");
}

async function toolTrial(workspaceRoot: string, mode: "hook" | "uncertain") {
  const hook = mode === "hook";
  const provider = fakeProvider(() =>
    provider.calls.length === 1
      ? toolCallMessage([toolCall("counter", {}, "counter")])
      : textMessage("resumed"),
  );
  const options = { workspaceRoot, sessionId: "evidence", provider, title: "fixture" };
  const session = await SessionController.createNew(options);
  let executions = 0;
  session.appContext.toolRuntime.registerTool(
    builtinTool(
      { name: "counter", description: "count effects", parameters: { type: "object" } },
      () => {
        executions++;
        return { status: hook ? "completed" : "unconfirmed", output: "observed" };
      },
    ),
  );
  if (hook) {
    session.appContext.hooks.register("ToolResultsReady", ({ results }) => {
      results.splice(0);
      throw new Error("hook failed");
    });
    await assert.rejects(session.handleUserMessage("act"), /hook failed/);
  } else {
    await session.handleUserMessage("act");
    assert.equal(session.getSnapshot().toolCalls[0]?.status, "unconfirmed");
    assert.deepEqual(
      (await SessionController.resume(options)).getSnapshot().recovery?.pending,
      session.getSnapshot().recovery?.pending,
    );
    await checkGate(session, provider);
  }
  // Read authority immediately, before close could republish the in-memory result.
  const reopened = await SessionController.resume(options);
  if (hook)
    check(
      "confirmedLost",
      completed(session, "counter", "observed") && completed(reopened, "counter", "observed"),
    );
  assert.deepEqual(reopened.getSnapshot().recovery?.pending, []);
  assert.equal(provider.calls.length, hook ? 1 : 2);
  await reopened.close();
  check("duplicateEffect", executions === 1);
}

async function concurrentWriters(workspaceRoot: string) {
  const store = new SessionStore(workspaceRoot);
  const provider = fakeProvider(() => textMessage("committed"));
  const options = { workspaceRoot, sessionId: "race", store, provider, title: "race" };
  const writers = [
    await SessionController.createNew(options),
    await SessionController.resume(options),
  ];
  const directory = store.pathForSession(options.sessionId);
  const files = async () =>
    Promise.all(
      (await fs.readdir(directory, { withFileTypes: true }))
        .filter((f) => f.isFile())
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(async (f) => [f.name, await fs.readFile(path.join(directory, f.name))]),
    );

  // Observe the losing transaction inside the real lock, before the winner can write again.
  const exclusive = SessionJournal.prototype.exclusive;
  let intact: boolean | undefined;
  try {
    const spies = (["appendFile", "writeFile", "link", "rename", "truncate", "rm"] as const).map(
      (method) => mock.method(fs, method),
    );
    const writes = () => spies.reduce((n, spy) => n + spy.mock.callCount(), 0);
    mock.method(
      SessionJournal.prototype,
      "exclusive",
      function (this: SessionJournal, write: () => Promise<void>) {
        return exclusive.call(this, async () => {
          const before = await files();
          const count = writes();
          try {
            await write();
          } catch (error) {
            intact = count === writes() && isDeepStrictEqual(before, await files());
            throw error;
          }
        });
      },
    );
    const outcomes = await Promise.allSettled(
      writers.map((writer, i) => writer.handleUserMessage("writer " + i)),
    );
    const winner = outcomes.findIndex((r) => r.status === "fulfilled");
    assert.notEqual(winner, -1);
    const loser = outcomes[1 - winner]!;
    assert.equal(loser.status, "rejected");
    assert.match(String(loser.reason), /unexpected bytes after the last checkpoint/);
    assert.equal(provider.calls.length, 1);
    const reader = await SessionController.resume(options);
    check(
      "staleWriterDamage",
      intact === true &&
        isDeepStrictEqual(reader.leadAgentState.messages, writers[winner]!.leadAgentState.messages),
    );
  } finally {
    mock.restoreAll();
  }
}

async function cancellation(workspaceRoot: string) {
  const options = {
    workspaceRoot,
    sessionId: "cancel",
    title: "cancel",
    provider: fakeProvider(() => toolCallMessage([toolCall("cleanup")])),
  };
  const session = await SessionController.createNew(options);
  const entered = Promise.withResolvers<void>();
  session.appContext.toolRuntime.registerTool(
    builtinTool(
      { name: "cleanup", description: "fail on abort", parameters: { type: "object" } },
      async (_, context) => {
        entered.resolve();
        await new Promise<void>((resolve) =>
          context!.signal!.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw new Error("cleanup failed token=hidden");
      },
    ),
  );
  const turn = session.handleUserMessage("act");
  await Promise.race([entered.promise, turn.then(() => assert.fail("tool never entered"))]);
  const stop = await session.cancelRun();
  const { run } = await turn;
  assert.equal(stop.status, "accepted");
  assert.equal(run.status, "interrupted");
  const persisted = (await SessionController.resume(options))
    .getSnapshot()
    .agentRuns.find((r) => r.id === run.id);
  check(
    "falseConfirmed",
    [stop.cleanup, run.cleanup, persisted?.cleanup].every((c) => c?.status === "unconfirmed"),
  );
  assert.deepEqual(stop.cleanup, run.cleanup);
  assert.deepEqual(persisted?.cleanup, run.cleanup);
  assert.match(String(run.cleanup?.errors), /cleanup failed/);
  assert.doesNotMatch(String(run.cleanup?.errors), /hidden/);
}

const windows: CrashWindow[] = [
  "before_intent",
  "after_intent",
  "after_effect",
  "after_result",
  "model_reply",
  "async_saved",
  "async_injected",
  "async_confirmed",
];
type Trial = (workspace: string) => Promise<void>;
const scenarios: Record<string, Trial> = {
  ...Object.fromEntries(windows.map((w) => [w, (root: string) => crashTrial(root, w)])),
  live_uncertain: (root) => toolTrial(root, "uncertain"),
  concurrent_writers: concurrentWriters,
  hook_throw: (root) => toolTrial(root, "hook"),
  cancel_cleanup_throw: cancellation,
};

console.log({ ...benchmarkEnvironment(), rounds });
const rows = [];
const started = performance.now();
for (const [scenario, trial] of Object.entries(scenarios)) {
  const samples: number[] = [];
  for (let round = 1; round <= rounds; round++) {
    const workspace = await fs.mkdtemp(path.resolve(".coil-matrix-"));
    try {
      const start = performance.now();
      await trial(workspace);
      samples.push(performance.now() - start);
    } catch (cause) {
      console.table(invariants);
      throw new Error(`${scenario} round ${round}/${rounds} failed`, { cause });
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  }
  samples.sort((a, b) => a - b);
  const ms = (q: number) => Number(samples[Math.ceil(q * samples.length) - 1]!.toFixed(3));
  rows.push({ scenario, passed: samples.length, total: rounds, p50_ms: ms(0.5), p95_ms: ms(0.95) });
}
console.table(rows);
console.table(invariants);
assert.equal(rows.length, 12);
assert.equal(invariants.unknownAdmitted.checks, 6 * rounds);
assert.equal(invariants.duplicateEffect.checks, 4 * rounds);
assert.equal(invariants.confirmedLost.checks, 5 * rounds);
assert.equal(invariants.falseConfirmed.checks, rounds);
assert.equal(invariants.staleWriterDamage.checks, rounds);
console.log({
  passed: rows.reduce((sum, r) => sum + r.passed, 0),
  total: rows.length * rounds,
  elapsed_ms: Math.round(performance.now() - started),
});
