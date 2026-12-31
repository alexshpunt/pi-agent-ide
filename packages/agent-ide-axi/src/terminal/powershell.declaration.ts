import type { ShellOptions, ShellResult } from "./shell.declaration.ts";

export declare function powershell(command: string, options?: ShellOptions): Promise<ShellResult>;
