import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") console.log(JSON.stringify({ id, result: {} }));
  if (method !== "tools/call") continue;
  const text = "中文" + (process.env.COIL_MCP_SECRET_FIXTURE ?? "");
  const bytes = Buffer.from(JSON.stringify({ id, result: { content: [{ type: "text", text }] } }));
  const split = bytes.indexOf("中") + 1;
  process.stdout.write(bytes.subarray(0, split));
  await delay(40);
  // The last JSON-RPC frame deliberately has no trailing newline.
  process.stdout.write(bytes.subarray(split), () => process.exit(0));
}
