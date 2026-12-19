#!/usr/bin/env node
// The CLI and the pinned engines are TypeScript; tsx loads them without a build step.
import { register } from "tsx/esm/api";

// `shutdown-fixer scan . | head` closes stdout early; that is not an error
process.stdout.on("error", (e) => {
  if (e.code === "EPIPE") process.exit(process.exitCode ?? 0);
  throw e;
});
register();
const { main } = await import("../src/cli.ts");
process.exitCode = await main(process.argv.slice(2));
