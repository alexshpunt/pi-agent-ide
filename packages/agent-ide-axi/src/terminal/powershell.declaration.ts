import type { ShellOptions, ShellResult } from "./shell.declaration.ts";

/** Runs a command in Windows PowerShell. */
export declare function powershell(command: string, options?: ShellOptions): Promise<ShellResult>;
