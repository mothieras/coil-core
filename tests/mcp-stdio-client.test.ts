import { loadConfiguredMcpTools } from "../src/core/tools/mcp/loader.js";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioMcpClient } from "../src/core/tools/mcp/stdioClient.js";

const fixture = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "echo-mcp-server.mjs",
);

test("demultiplexes concurrent tool calls sharing one stdio process", async () => {
  const client = new StdioMcpClient({
    name: "echo",
    command: process.execPath,
    args: [fixture],
  });

  try {
    // Both calls share one StdioMcpClient (and one child process). The server
    // replies out of order, so a correct demux must route each result by id.
    const [a, b] = await Promise.all([
      client.callTool("echo", { tag: "A" }),
      client.callTool("echo", { tag: "B" }),
    ]);

    assert.deepEqual((a as { echo?: unknown }).echo, { tag: "A" });
    assert.deepEqual((b as { echo?: unknown }).echo, { tag: "B" });
  } finally {
    await client.close();
  }
});

test("stdio drains split UTF-8 and the final frame without inheriting unrelated secrets", async () => {
  const key = "COIL_MCP_SECRET_FIXTURE";
  const saved = process.env[key];
  process.env[key] = "hidden";
  const client = new StdioMcpClient({
    name: "split",
    command: process.execPath,
    args: [
      "--import",
      "tsx",
      fileURLToPath(new URL("./fixtures/split-mcp-server.ts", import.meta.url)),
    ],
  });
  try {
    const result = await client.callTool("echo", {});
    assert.deepEqual(result.content, [{ type: "text", text: "中文" }]);
  } finally {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
    await client.close();
  }
});

test("project MCP is disabled before reading config and approval sees every change", async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "mcp-opt-out-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = path.join(dir, ".coil/config/mcp.json");
  await fs.mkdir(path.dirname(config), { recursive: true });
  await fs.writeFile(config, "invalid");
  assert.deepEqual(await loadConfiguredMcpTools(dir, { projectMcp: false }), []);
  const seen: string[] = [];
  for (const arg of ["first", "changed"]) {
    const server = {
      command: process.execPath,
      args: ["-e", "process.exit(1)", arg],
      inheritEnv: ["SECRET"],
    };
    await fs.writeFile(config, JSON.stringify({ servers: { local: server } }));
    assert.deepEqual(
      await loadConfiguredMcpTools(dir, {
        approve: (servers) => {
          assert.equal(servers[0]?.inheritEnv, undefined);
          seen.push(servers[0]!.args.at(-1)!);
          return false;
        },
      }),
      [],
    );
  }
  assert.deepEqual(seen, ["first", "changed"]);
});
