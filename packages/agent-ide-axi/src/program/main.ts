#!/usr/bin/env node
import { enableCompileCache } from "node:module";

// The other modules load faster from the second start on.
enableCompileCache();

const [command, ...args] = process.argv.slice(2);
const { runProgram } = await import("./run-program.ts");
await runProgram(command, args);
