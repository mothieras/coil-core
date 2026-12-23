#!/usr/bin/env node
import { formatStartupError } from "./core/config/startupError.js";

async function main(): Promise<void> {
  try {
    // Model configuration is resolved lazily during startup. Keep both module
    // loading and TUI initialization inside the setup error boundary.
    const { runTui } = await import("./tui/app.js");
    await runTui();
  } catch (error) {
    const friendly = formatStartupError(error);
    console.error(friendly ?? error);
    process.exit(1);
  }
}

void main();
