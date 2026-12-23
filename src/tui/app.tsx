import React from "react";
import { createInterface } from "node:readline/promises";
import { SessionOwner } from "./sessionOwner.js";
import { useApp } from "ink";
import { createPermissionChecker } from "../core/permission/permission.js";
import type { CheckPermissionFn } from "../core/permission/types.js";
import { openModelConnection } from "../core/providers/index.js";
import { SessionController } from "../core/session/controller.js";
import { SessionStore } from "../core/session/store/sessionStore.js";
import { loadConfiguredMcpTools } from "../core/tools/mcp/index.js";
import type { ToolProviderLoadResult } from "../core/tools/types.js";
import { App } from "./components/App.js";
import { createPermissionBridge } from "./permissionBridge.js";
import { useSession } from "./useSession.js";
import { renderTerminal } from "./terminal.js";

export async function runTui(): Promise<void> {
  const workspaceRoot = process.cwd();
  const modelConnection = await openModelConnection(workspaceRoot);
  const store = new SessionStore(workspaceRoot);
  const bridge = createPermissionBridge();
  const checkPermission: CheckPermissionFn = createPermissionChecker(
    workspaceRoot,
    (toolName, input, reason, context) => bridge.request(toolName, input, reason, context),
  );
  let approvedConfig: string | undefined;
  let declined = false;
  const loadProviders = (): Promise<ToolProviderLoadResult[]> =>
    loadConfiguredMcpTools(workspaceRoot, {
      projectMcp: !declined && !process.argv.includes("--no-project-mcp"),
      approve: async (servers) => {
        const config = JSON.stringify(servers);
        if (approvedConfig !== undefined) {
          if (config !== approvedConfig)
            throw new Error("Project MCP configuration changed. Restart to review it.");
          return true;
        }
        if (!servers.length) {
          approvedConfig = config;
          return true;
        }
        if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        try {
          console.log("Project MCP · " + JSON.stringify(workspaceRoot + "/.coil/config/mcp.json"));
          for (const { name, command, args, env } of servers)
            console.log(JSON.stringify({ name, command, args, envKeys: Object.keys(env ?? {}) }));
          const answer = await prompt.question("Start these local processes? [y/N] ");
          if (answer.trim().toLowerCase() !== "y") {
            declined = true;
            return false;
          }
          approvedConfig = config;
          return true;
        } finally {
          prompt.close();
        }
      },
    });

  const providers = await loadProviders();
  let controller: SessionController;
  try {
    controller = await SessionController.createNew({
      workspaceRoot,
      store,
      checkPermission,
      provider: modelConnection.provider,
      toolProviderResults: providers,
    });
  } catch (error) {
    await closeProviders(providers);
    throw error;
  }

  const owner = new SessionOwner(controller);
  try {
    controller.registerRuntimeHooks();

    function Root(): React.ReactElement {
      const { exit } = useApp();
      const session = useSession({
        workspaceRoot,
        store,
        checkPermission,
        bridge,
        initialController: controller,
        owner,
        loadProviders,
        onExit: (code) =>
          code
            ? exit(new Error("Forced exit after session close failed. Save unconfirmed."))
            : exit(),
        modelConnection,
      });
      return <App session={session} />;
    }

    const instance = renderTerminal(<Root />);
    await instance.waitUntilExit();
    // /exit and Ctrl+C both await useSession.shutdown() before Root requests exit.
  } finally {
    // Also close the active or switching controller after render failures.
    await owner.close().catch(() => undefined);
  }
}

async function closeProviders(results: readonly ToolProviderLoadResult[]): Promise<void> {
  for (const r of results) {
    try {
      await r.close?.();
    } catch {
      /* best effort */
    }
  }
}
