import type { ShellOptions, ShellResult } from "./shell.declaration.ts";

export declare function bash(command: string, options?: ShellOptions): Promise<ShellResult>;
