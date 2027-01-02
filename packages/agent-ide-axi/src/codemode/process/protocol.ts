import type net from "node:net";

import type { ScriptOrigin } from "#src/codemode/agent-program.ts";
import type { CallState } from "#src/codemode/call-state.ts";
import type { CallerTool } from "#src/codemode/caller-tools.ts";
import type { ScriptResult } from "#src/codemode/run-script.ts";
import type { AgentTools } from "#src/mcp-servers/agent-server.ts";

/**
 * A client opens one connection for each script or question. It sends one request line and gets reply lines. It
 * runs the tools of its own that the script calls, and sends their results. When it closes the
 * connection before the result, the process cancels the script.
 */
export interface ScriptRequest {
  /** Unique in the chat. */
  readonly id: string;
  readonly code: string;
  /** Whether the client wants the nested calls. */
  readonly withCalls?: boolean;
  /** The call of the agent that runs the script. */
  readonly origin?: ScriptOrigin | undefined;
  readonly agent?: AgentTools | undefined;
  /** The tools that the client runs itself. */
  readonly callerTools?: readonly CallerTool[] | undefined;
  /** For a script that does not say it itself. */
  readonly maxOutputTokens?: number | undefined;
}

/** Asks in place of a script whether something still runs in the chat. */
export interface BusyRequest {
  readonly ask: "busy";
}

/** What a client sends after its request. */
export type CallerToolResult = {
  /** The `id` of the call. */
  readonly id: number;
} & ({ readonly value: unknown } | { readonly error: string });

export type ScriptReply =
  /** The script runs from now on, so the client must not send it a second time. */
  | { readonly type: "started" }
  | { readonly type: "call"; readonly state: CallState }
  /** The client must run its tool. */
  | {
      readonly type: "callerTool";
      readonly id: number;
      readonly name: string;
      readonly input: unknown;
    }
  /** Nobody waits for the result any more. */
  | { readonly type: "callerToolCancelled"; readonly id: number }
  | ({ readonly type: "result" } & ScriptResult)
  | { readonly type: "busy"; readonly busy: boolean };

/** What the client tells a process that it starts, as JSON in the last argument. */
export interface ChatProcessOptions {
  readonly socket: string;
  /** Keeps what the chat must not lose when the process ends. */
  readonly stateFile: string;
  readonly sessionId: string;
  readonly cwd: string;
  /** The process ends when it had nothing to do for this time. */
  readonly idleMs: number;
  /** The only program that can use the chat. The process ends soon after it. */
  readonly ownerPid?: number | undefined;
}

export function sendLine(
  socket: net.Socket,
  value: ScriptRequest | BusyRequest | CallerToolResult | ScriptReply,
): void {
  socket.write(`${JSON.stringify(value)}\n`);
}

/** The values that the other side sends, until one of the sides closes the connection. */
export async function* receiveLines(socket: net.Socket): AsyncGenerator {
  const text = new TextDecoder();
  // An image can come in thousands of parts, so they are joined only at the end of their line.
  let parts: string[] = [];
  try {
    for await (const chunk of socket as AsyncIterable<Buffer>) {
      const [first = "", ...rest] = text.decode(chunk, { stream: true }).split("\n");
      parts.push(first);
      for (const next of rest) {
        yield JSON.parse(parts.join(""));
        parts = [next];
      }
    }
  } catch (error) {
    // A broken connection is for the reader the same as a closed one.
    if (error instanceof SyntaxError) throw error;
  }
}
