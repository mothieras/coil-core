import type { ToolInvocationContext } from "../input.js";
import { startManagedProcess } from "./process.js";
import { isDangerousCommand } from "./shellSafety.js";
import { builtinTool, type RegisteredTool, type ToolExecutionResult } from "../types.js";

async function runBash(
  command: string,
  workspaceRoot: string,
  context?: ToolInvocationContext,
): Promise<ToolExecutionResult> {
  if (isDangerousCommand(command)) {
    return { status: "blocked", output: "Dangerous command blocked" };
  }

  const commandProcess = startManagedProcess(command, workspaceRoot, {
    signal: context?.signal,
    timeoutMs: 120_000,
  });
  context?.retain?.(commandProcess.settled);
  const result = await commandProcess.done;
  return result.code === 0
    ? { status: "completed", output: result.output }
    : {
        status: "error",
        output: `Command exited ${result.code ?? result.signal}\n${result.output}`,
      };
}

export function createBashTool(deps: { workspaceRoot: string }): RegisteredTool {
  return builtinTool(
    {
      name: "bash",
      description: "Run a shell command.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", pattern: "\\S" },
        },
        required: ["command"],
      },
    },
    (input, context) => runBash(input.command as string, deps.workspaceRoot, context),
  );
}
