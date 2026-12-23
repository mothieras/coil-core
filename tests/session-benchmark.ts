import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { mock } from "node:test";
import { SessionController } from "../src/core/session/controller.js";
import { benchmarkEnvironment } from "./helpers/benchmark.js";
import { fakeProvider, textMessage } from "./helpers/pi.js";

// Optional paired run. Keep cwd, script, helpers and installed dependencies identical.
if (process.argv.includes("--compare")) {
  const revision = "a1a8c0a428c90b28e6f5cb7866aa4be574792719";
  const base = await fs.mkdtemp(path.resolve(".coil-before-"));
  try {
    const archive = execFileSync(
      "git",
      ["archive", revision, "src", "package.json", "tsconfig.json"],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    execFileSync("tar", ["-xf", "-", "-C", base], { input: archive });
    await fs.mkdir(path.join(base, "tests/helpers"), { recursive: true });
    for (const file of [
      "tests/session-benchmark.ts",
      "tests/helpers/pi.ts",
      "tests/helpers/benchmark.ts",
    ]) {
      await fs.copyFile(file, path.join(base, file));
    }
    // The old implementation is measured, not subjected to the new growth gate.
    execFileSync(
      process.execPath,
      ["--import", "tsx", path.join(base, "tests/session-benchmark.ts"), "--baseline", revision],
      { stdio: "inherit" },
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}
console.log({
  ...benchmarkEnvironment(),
  source: process.argv.includes("--baseline") ? process.argv.at(-1) : "workspace",
});

// Count successful application writes, including atomic temporary files, once.
const workspaceRoot = await fs.mkdtemp(path.resolve(".coil-bench-"));
const bytes = { journal: 0, context: 0, views: 0 };
for (const method of ["writeFile", "appendFile"] as const) {
  const write = fs[method];
  mock.method(fs, method, async (...args: Parameters<typeof write>) => {
    await Reflect.apply(write, fs, args);
    const [file, data] = args;
    if (typeof file !== "string" || !file.startsWith(workspaceRoot)) return;
    assert.ok(typeof data === "string" || Buffer.isBuffer(data));
    const name = path.basename(file);
    const key = name.startsWith("events.jsonl")
      ? "journal"
      : name.startsWith("lead-checkpoint-")
        ? "context"
        : "views";
    bytes[key] += Buffer.byteLength(data);
  });
}
const options = {
  workspaceRoot,
  sessionId: "sizing",
  provider: fakeProvider(() => textMessage("a".repeat(200))),
};
try {
  const session = await SessionController.createNew({ ...options, title: "Sizing" });
  const rows = [];
  let verified = 0;
  for (let n = 1; n <= 80; n++) {
    await session.handleUserMessage("u".repeat(200));
    if (![10, 20, 40, 80].includes(n)) continue;
    const samples: number[] = [];
    assert.equal(session.leadAgentState.messages.length, 2 * n);
    for (let i = -5; i < 50; i++) {
      const start = performance.now();
      const reader = await SessionController.resume(options);
      if (i >= 0) samples.push(performance.now() - start);
      // Read-only probes never close (close would append a checkpoint).
      assert.deepEqual(reader.leadAgentState.messages, session.leadAgentState.messages);
      assert.deepEqual(
        reader.getSnapshot().recovery,
        session.getSnapshot().recovery ?? { pending: [] },
      );
      assert.deepEqual(
        reader.getSnapshot().conversationMessages,
        session.getSnapshot().conversationMessages,
      );
      assert.deepEqual(
        reader.getSnapshot().leadAgentMessages,
        session.getSnapshot().leadAgentMessages,
      );
      verified++;
    }
    samples.sort((a, b) => a - b);
    const quantile = (q: number) => Number(samples[Math.ceil(q * samples.length) - 1]!.toFixed(3));
    rows.push({
      n,
      ...bytes,
      total: bytes.journal + bytes.context + bytes.views,
      p50: quantile(0.5),
      p95: quantile(0.95),
    });
  }
  console.table(rows);
  await session.close();
  const growth = rows[3]!.total / rows[2]!.total;
  console.log({
    verified,
    growth,
    includingClose: { ...bytes, total: bytes.journal + bytes.context + bytes.views },
  });
  if (process.argv.includes("--check")) assert.ok(growth < 2.5, "write growth exceeds 2.5x");
} finally {
  mock.restoreAll();
  await fs.rm(workspaceRoot, { recursive: true, force: true });
}
