import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink-testing-library";
import { setTimeout as delay } from "node:timers/promises";
import { SessionStore } from "../src/core/session/store/sessionStore.js";
import { SessionController } from "../src/core/session/controller.js";
import { useSession, type UseSessionApi } from "../src/tui/useSession.js";
import { SessionOwner } from "../src/tui/sessionOwner.js";
import { createPermissionBridge } from "../src/tui/permissionBridge.js";
import { App } from "../src/tui/components/App.js";
import { fakeProvider, textMessage } from "./helpers/pi.js";

async function until(predicate: () => boolean) {
  const end = Date.now() + 3000;
  while (!predicate() && Date.now() < end) await delay(15);
  assert.ok(predicate());
}

async function mount(t: TestContext, fail = false) {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "tui-session-"));
  const store = new SessionStore(workspaceRoot);
  const bridge = createPermissionBridge();
  const exits: number[] = [];
  let closes = 0;
  const controller = await SessionController.createNew({
    workspaceRoot,
    store,
    title: "test",
    provider: fakeProvider(() => textMessage("ok")),
    toolProviderResults: [
      {
        tools: [],
        diagnostics: [],
        close: () => {
          closes++;
          if (fail) throw new Error("fixture provider close failed");
        },
      },
    ],
  });
  let api: UseSessionApi;
  const owner = new SessionOwner(controller);
  function Root() {
    api = useSession({
      workspaceRoot,
      store,
      bridge,
      initialController: controller,
      owner,
      checkPermission: async () => ({ allowed: true }),
      loadProviders: async () => [],
      onExit: (code) => exits.push(code ?? 0),
    });
    return <App session={api} />;
  }
  const app = render(<Root />);
  t.after(async () => {
    app.unmount();
    await owner.close().catch(() => {});
    await rm(workspaceRoot, { recursive: true, force: true });
  });
  await delay(60);
  return { workspaceRoot, controller, app, owner, exits, api: () => api, closes: () => closes };
}

test("Ink Ctrl+D after a failed close requires a second decision and exits nonzero", async (t) => {
  const ui = await mount(t, true);
  ui.app.stdin.write("\x04");
  await until(() => ui.api().phase === "close-failed");
  assert.deepEqual(ui.exits, []);
  assert.match(ui.app.lastFrame() ?? "", /Ctrl\+D again/);
  assert.match(JSON.stringify(ui.api().state.log), /fixture provider close failed/);
  ui.app.stdin.write("\x04");
  await until(() => ui.exits.length === 1);
  assert.deepEqual(ui.exits, [1]);
  assert.equal(ui.closes(), 1);
});

test("Ctrl+C after a wake cancels both owners and suppresses late results", async (t) => {
  const ui = await mount(t);
  const inbox = ui.controller.appContext.inbox;
  const original = ui.controller.handleUserMessage.bind(ui.controller);
  const ids: string[] = [];
  t.mock.method(ui.controller, "handleUserMessage", async (text: string) => {
    const turn = await original(text);
    const job = {
      id: "slow",
      kind: "background" as const,
      status: "running" as const,
      ownerRunId: turn.run.id,
      result: "",
      record: { id: "slow", status: "running", commandSummary: "test" },
    };
    inbox.register(job);
    inbox.settle({
      ...job,
      id: "quick",
      status: "completed",
      result: "fast",
      record: { ...job.record, id: "quick", status: "completed" },
    });
    return turn;
  });
  const cancel = ui.controller.cancelRun.bind(ui.controller);
  t.mock.method(ui.controller, "cancelRun", (id: string) => {
    ids.push(id);
    return cancel(id);
  });
  ui.api().submit("start");
  await until(
    () => ui.api().phase === "waiting-async" && ui.controller.getSnapshot().agentRuns.length === 2,
  );
  ui.app.stdin.write("\x03");
  await until(() => !ui.api().busy);
  assert.deepEqual(
    ids,
    ui.controller.getSnapshot().agentRuns.map((r) => r.id),
  );
  assert.equal(ui.controller.hasPendingAsyncWork(), false);
});

test("shutdown during a switch closes both the current and the arriving session", async (t) => {
  const ui = await mount(t);
  const loading = Promise.withResolvers<SessionController>();
  const switched = ui.owner.switchTo(() => loading.promise);
  const closing = ui.owner.close();
  const next = await SessionController.createNew({ workspaceRoot: ui.workspaceRoot });
  loading.resolve(next);
  await Promise.all([closing, switched]);
  assert.equal(next.getSnapshot().session?.status, "closed");
  assert.equal(ui.closes(), 1);
});

test("failed close during resume never binds a closed session as usable", async (t) => {
  const ui = await mount(t, true);
  const next = await SessionController.createNew({
    workspaceRoot: ui.workspaceRoot,
    sessionId: "target",
  });
  await next.close();
  ui.api().submit("/resume target");
  await until(() => ui.api().phase === "close-failed");
  assert.equal(ui.api().busy, true);
  assert.equal(ui.closes(), 1);
  ui.api().quit();
  assert.deepEqual(ui.exits, [1]);
});

test("the application owner closes the active resumed session on unmount", async (t) => {
  const ui = await mount(t);
  const target = await SessionController.createNew({
    workspaceRoot: ui.workspaceRoot,
    sessionId: "target",
  });
  await target.close();
  ui.api().submit("/resume target");
  await until(() => ui.owner.current.getSnapshot().session?.id === "target");
  assert.equal(ui.closes(), 1);
  ui.app.unmount();
  await ui.owner.close();
  assert.equal(ui.owner.current.getSnapshot().session?.status, "closed");
});
