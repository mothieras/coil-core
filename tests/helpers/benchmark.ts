import { execFileSync } from "node:child_process";
import os from "node:os";

export function benchmarkEnvironment() {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  return {
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    node: process.version,
    sha: git("rev-parse", "HEAD"),
    dirty: git("status", "--porcelain").length > 0,
  };
}
