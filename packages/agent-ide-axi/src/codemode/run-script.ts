import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  type CodemodeOutputItem,
  type CodemodeResult,
  CodemodeSandbox,
  type CodemodeSandboxOptions,
  type CodemodeStoreWrites,
  parseCodemodeSource,
} from "@earendil-works/pi-codemode";
import type { HostTool, ToolResult } from "agent-ide-host";

import type { ScriptServers } from "#src/mcp-servers/chat-servers.ts";
import { callerScriptTools, type CallerTools } from "./caller-tools.ts";
import type { NestedCallListener, ScriptHost, ScriptTool } from "./script-host.ts";

/** A script that needs more fails, and the process of the chat goes on. */
const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
/** Claude Code moves a longer text to a file, and Codex cuts it. */
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
const CHARS_PER_TOKEN = 4;

export type ScriptContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

export interface ScriptResult {
  readonly content: readonly ScriptContent[];
  readonly isError: boolean;
}

export interface ScriptRun {
  readonly host: ScriptHost;
  /** The MCP servers of the user. */
  readonly servers?: ScriptServers | undefined;
  /** The tools of the program that runs the script. */
  readonly callerTools?: CallerTools | undefined;
  readonly scriptId: string;
  readonly code: string;
  /** What `load` returns. Only a script that succeeds changes it. */
  readonly store: Record<string, unknown>;
  readonly signal: AbortSignal;
  readonly listener?: NestedCallListener | undefined;
  /** For a script that does not say it itself. */
  readonly maxOutputTokens?: number | undefined;
  /** Where the engine finds its files when it is bundled. */
  readonly engine?: Pick<CodemodeSandboxOptions, "wasm" | "workerUrl"> | undefined;
}

/** Runs one script on the tools of the host. A script that fails is a result with `isError`. */
export async function runScript(run: ScriptRun): Promise<ScriptResult> {
  let source: ReturnType<typeof parseCodemodeSource>;
  try {
    source = parseCodemodeSource(run.code);
  } catch (error) {
    return failure(`Script error:\n${(error as Error).message}`);
  }

  const { servers, callerTools } = run;
  const callTool = toolCaller(run);
  const sandbox = new CodemodeSandbox({
    tools: scriptTools(
      [
        ...run.host.getAllTools().filter((tool) => tool.exposure !== "hidden"),
        ...(callerTools === undefined ? [] : callerScriptTools(callerTools)),
      ],
      callTool,
    ),
    globals: [...(servers?.globals ?? [])],
    timeoutMs: source.options.timeoutMs ?? Number.POSITIVE_INFINITY,
    memoryLimitBytes: MEMORY_LIMIT_BYTES,
    ...run.engine,
  });
  let result: CodemodeResult;
  try {
    result = await sandbox.execute(source.code, {
      signal: run.signal,
      store: run.store,
      ...(servers !== undefined && {
        pendingNamespaces: servers.namespaces,
        executePending: async (name, input, { signal }) =>
          callTool(servers.tool(name), input, signal),
      }),
    });
  } finally {
    await sandbox.close();
  }
  if (result.ok) applyWrites(run.store, result.storeWrites);
  const content = await limitText(
    scriptContent(result),
    source.options.maxOutputTokens ?? run.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
  );
  return { content, isError: !result.ok };
}

type ToolCaller = (tool: ScriptTool, input: unknown, signal: AbortSignal) => Promise<unknown>;

/** Runs the calls of one script, so that the program around the agent can show them. */
function toolCaller({ host, scriptId, listener }: ScriptRun): ToolCaller {
  let count = 0;
  return async (tool, input, signal) => {
    const call = {
      id: `${scriptId}/${++count}`,
      scriptId,
      toolName: tool.name,
      input: (input ?? {}) as Record<string, unknown>,
    };
    return scriptValue(tool, await host.callTool(tool, call, signal, listener));
  };
}

function scriptTools(
  tools: readonly ScriptTool[],
  callTool: ToolCaller,
): CodemodeSandboxOptions["tools"] {
  return tools.map((tool) => ({
    name: tool.name,
    // The global `ALL_TOOLS` has it, and Codex tells its models to search there.
    description: tool.description,
    execute: (input, { signal }) => callTool(tool, input, signal),
  }));
}

/** A tool with a schema for its output gives the script that value, each other tool its text. */
function scriptValue(tool: HostTool, result: ToolResult<unknown>): unknown {
  if (tool.outputSchema !== undefined && result.structuredContent !== undefined)
    return result.structuredContent;
  const text = result.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
  if (result.isError === true) throw new Error(text || `${tool.name} failed`);
  return text;
}

function applyWrites(store: Record<string, unknown>, writes: CodemodeStoreWrites): void {
  for (const key of writes.delete) delete store[key];
  Object.assign(store, writes.set);
}

function scriptContent(result: CodemodeResult): ScriptContent[] {
  const output = [...result.output];
  if (result.ok && result.value !== undefined)
    output.push({
      type: "text",
      text: typeof result.value === "string" ? result.value : JSON.stringify(result.value),
    });
  const content = labelTexts(output);
  if (!result.ok) content.push({ type: "text", text: errorText(result) });
  if (content.length === 0) content.push({ type: "text", text: "The script returned nothing." });
  return content;
}

/** Several texts get a heading each, because an agent joins them. The console goes last. */
function labelTexts(output: readonly CodemodeOutputItem[]): ScriptContent[] {
  const total = output.filter((item) => item.type === "text" && item.console !== true).length;
  const content: ScriptContent[] = [];
  const lines: string[] = [];
  let index = 0;
  for (const item of output) {
    if (item.type === "image") content.push(item);
    else if (item.console === true) lines.push(item.text);
    else {
      index++;
      const heading = total > 1 ? `==> text ${index}/${total} <==\n` : "";
      content.push({ type: "text", text: heading + item.text });
    }
  }
  if (lines.length > 0)
    content.push({
      type: "text",
      text: `<console_output>\n${lines.join("\n")}\n</console_output>`,
    });
  return content;
}

function errorText({ error, calls }: Extract<CodemodeResult, { ok: false }>): string {
  const reason = {
    script: error.stack ?? `${error.name ?? "Error"}: ${error.message}`,
    timeout: `The script ran out of time: ${error.message}`,
    aborted: `The script was cancelled: ${error.message}`,
    sandbox: `The script engine failed: ${error.message}`,
  }[error.kind];
  const done =
    calls.length === 0
      ? "The script called no function before it failed."
      : `Calls before the failure, which stay in effect: ${calls.map(({ name, status }) => `${name} (${status})`).join(", ")}`;
  return `Script error:\n${reason}\n\n${done}`;
}

/** Keeps the start and the end of a text that is too long. A file gets all of it. */
async function limitText(content: ScriptContent[], maxTokens: number): Promise<ScriptContent[]> {
  const limit = maxTokens * CHARS_PER_TOKEN;
  const all = content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
  if (all.length <= limit) return content;
  const half = Math.floor(limit / 2);
  const removed = Math.ceil((all.length - 2 * half) / CHARS_PER_TOKEN);
  const file = path.join(os.tmpdir(), `codemode-${randomUUID()}.txt`);
  await writeFile(file, all, { mode: 0o600 });
  const text = `${all.slice(0, half).replace(/[\uD800-\uDBFF]$/u, "")}\n[… about ${removed} tokens left out. The complete output is in ${file} …]\n${all.slice(-half).replace(/^[\uDC00-\uDFFF]/u, "")}`;
  return [{ type: "text", text }, ...content.filter((item) => item.type === "image")];
}

function failure(text: string): ScriptResult {
  return { content: [{ type: "text", text }], isError: true };
}
