import { constants } from "node:fs";
import { realpath, lstat, open } from "node:fs/promises";
import path from "node:path";
import { ToolExecutionError } from "../errors.js";

async function nearestExistingPath(targetPath: string): Promise<string> {
  let current = targetPath;

  while (true) {
    try {
      await lstat(current);
      return current;
    } catch (e) {
      const error = e as NodeJS.ErrnoException;
      if (error.code !== "ENOENT") throw e;
    }

    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

function isInsideWorkspace(workdir: string, target: string): boolean {
  const relativePath = path.relative(workdir, target);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

export async function safePath(inputPath: string, workspaceRoot: string): Promise<string> {
  const workdir = await realpath(workspaceRoot);
  const resolvedPath = path.resolve(workdir, inputPath);
  const existingPath = await nearestExistingPath(resolvedPath);
  const realExistingPath = await realpath(existingPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ELOOP")
      throw new ToolExecutionError("Unsafe or dangling symbolic link.");
    throw error;
  });

  if (!isInsideWorkspace(workdir, realExistingPath)) {
    throw new ToolExecutionError("Path escapes workspace.");
  }

  if (!isInsideWorkspace(workdir, resolvedPath)) {
    throw new ToolExecutionError("Path escapes workspace.");
  }

  return path.resolve(realExistingPath, path.relative(existingPath, resolvedPath));
}

export async function writeCheckedFile(filePath: string, content: string): Promise<void> {
  const file = await open(
    filePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
  );
  try {
    await file.writeFile(content, "utf8");
  } finally {
    await file.close();
  }
}
