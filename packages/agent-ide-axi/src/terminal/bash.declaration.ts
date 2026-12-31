import type { ShellOptions, ShellResult } from "./shell.declaration.ts";

/** Runs a command in Bash. */
export declare function bash(command: string, options?: ShellOptions): Promise<ShellResult>;
