import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { ChatClient, type ChatClientOptions } from "#src/codemode/process/chat-client.ts";

/** The build of the program sets it to the hash of the files of the background process. */
declare const AGENT_IDE_AXI_BUILD: string | undefined;

/** The version of the background process. All copies of the source count as one version. */
export const VERSION = typeof AGENT_IDE_AXI_BUILD === "string" ? AGENT_IDE_AXI_BUILD : "source";

/** A client for the background process that is a part of this program. */
export function chatClient(
  chat: string,
  {
    node = [process.execPath, ...process.execArgv],
    env,
    cwd = process.cwd(),
    ...options
  }: Partial<Pick<ChatClientOptions, "idleMs" | "single" | "cwd">> & {
    /** The command of Node.js, for a program that runs in something else. */
    readonly node?: readonly [string, ...string[]];
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): ChatClient {
  // The build puts the background process next to this module.
  const url =
    VERSION === "source"
      ? import.meta.resolve("#src/codemode/process/main.ts")
      : new URL("chat-process.js", import.meta.url);
  return new ChatClient({
    ...options,
    chat,
    cwd,
    program: {
      command: node[0],
      args: [...node.slice(1), fileURLToPath(url)],
      version: VERSION,
      ...(env === undefined ? {} : { env }),
    },
  });
}

/** Circus sets the terminal for all programs of a chat, so they share one background process. */
export function terminalChat(): string | undefined {
  return process.env.HC_TERMINAL_ID === undefined
    ? undefined
    : `terminal ${process.env.HC_TERMINAL_ID}`;
}

/** The chat of the agent that started this program. `alone` shares it with no other program of the terminal. */
export function chatForAgent({ alone = false }: { readonly alone?: boolean } = {}): ChatClient {
  const terminal = alone ? undefined : terminalChat();
  // Without a terminal of Circus, each program belongs to one chat of its agent.
  return terminal === undefined
    ? chatClient(`server ${randomUUID()}`, { single: true })
    : chatClient(terminal);
}
