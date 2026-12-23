import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CrashWindow } from "../fixtures/session-crash.js";

const fixture = fileURLToPath(new URL("../fixtures/session-crash.ts", import.meta.url));

export async function crash(workspace: string, window: CrashWindow): Promise<void> {
  const child = fork(fixture, [workspace, window], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  const exited = once(child, "exit");
  try {
    const message = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(8_000) }),
      exited.then(() => {
        throw new Error(`Fixture exited before ${window}: ${stderr}`);
      }),
    ]);
    assert.equal(message[0], "checkpoint reached");
  } finally {
    child.kill("SIGKILL");
    const [code, signal] = await exited;
    assert.deepEqual([code, signal], [null, "SIGKILL"], stderr);
  }
}

export async function effects(workspace: string): Promise<string> {
  try {
    return await fs.readFile(path.join(workspace, "effects"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  }
}
