import type { ToolProviderLoadResult } from "../types.js";
import { loadMcpConfig, type McpServerConfig } from "./config.js";
import { loadMcpTools } from "./provider.js";
import { StdioMcpClient } from "./stdioClient.js";

export async function loadConfiguredMcpTools(
  workspaceRoot: string,
  options: {
    projectMcp?: boolean;
    inheritEnv?: readonly string[];
    approve?: (servers: readonly McpServerConfig[]) => boolean | Promise<boolean>;
  } = {},
): Promise<ToolProviderLoadResult[]> {
  if (options.projectMcp === false) return [];
  const servers = await loadMcpConfig(workspaceRoot);
  if (options.approve && !(await options.approve(structuredClone(servers)))) return [];
  const results: ToolProviderLoadResult[] = [];
  for (const server of servers) {
    const client = new StdioMcpClient({ ...server, inheritEnv: options.inheritEnv });
    const result = await loadMcpTools({
      serverName: server.name,
      client,
    });
    results.push({
      ...result,
      close: () => client.close(),
    });
  }
  return results;
}
