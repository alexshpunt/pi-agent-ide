import { type DiscoveryTool } from "@earendil-works/pi-codemode/discovery";
import type { ToolResult } from "agent-ide-host";
import { Type } from "typebox";

import type { ScriptTool } from "./script-host.ts";

/** A tool that the caller of a script runs itself, such as an own tool of Codex. */
export interface CallerTool {
  /** A script calls it as `tools.<name>`. */
  readonly name: string;
  readonly description: string;
  /** JSON Schema. */
  readonly inputSchema?: Record<string, unknown> | undefined;
  readonly outputSchema?: Record<string, unknown> | undefined;
}

export type CallTool = (name: string, input: unknown, signal: AbortSignal) => Promise<unknown>;

/** The tools of the caller for one script. */
export interface CallerTools {
  readonly tools: readonly CallerTool[];
  /** Gives the value for the script. */
  readonly call: CallTool;
}

export function callerScriptTools({ tools, call }: CallerTools): readonly ScriptTool[] {
  return tools.map(({ name, description }) => ({
    name,
    label: name,
    description,
    // The caller checks the input and limits the time itself.
    parameters: Type.Unknown(),
    outputSchema: Type.Unknown(),
    hasOwnLimit: true,
    execute: async (_id, input, signal = new AbortController().signal) =>
      valueResult(await call(name, input, signal)),
  }));
}

/** What `api` tells about the tools. */
export function callerDiscoveryTools({ tools }: CallerTools): readonly DiscoveryTool[] {
  return tools.map(({ name, description, inputSchema, outputSchema }) => ({
    name,
    description,
    ...(inputSchema !== undefined && { inputSchema }),
    // Not each of them tells what it returns, and then it is not always text.
    outputSchema: outputSchema ?? {},
  }));
}

/** The text is for the chat, and the script gets the value. */
function valueResult(value: unknown): ToolResult<unknown> {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return {
    content: [{ type: "text", text }],
    details: undefined,
    structuredContent: value as NonNullable<ToolResult<unknown>["structuredContent"]>,
  };
}
