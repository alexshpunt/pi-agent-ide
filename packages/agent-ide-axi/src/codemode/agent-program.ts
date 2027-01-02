import { Type } from "typebox";
import { Value } from "typebox/value";

import { postToSocket, type SocketAnswer } from "#src/core/socket-request.ts";

/** The socket of the program around the agent, such as the agent host of Circus. */
export const SOCKET_VARIABLE = "CODEMODE_CALLS_SOCKET";
const ANSWER_LIMIT_MS = 30_000;
/** The program has no open chat with the call of the script. */
export const UNKNOWN_SCRIPT = 409;

/** How the program finds the call that runs a script: by its ID, or by its text in a session. */
export type ScriptOrigin =
  | { readonly call: string }
  | { readonly session: string; readonly code: string };

const Metadata = Type.Object({
  "claudecode/toolUseId": Type.Optional(Type.String()),
  // Codex.
  callId: Type.Optional(Type.String()),
  "ai.opencode/sessionID": Type.Optional(Type.String()),
});

/** Reads the `_meta` of an MCP call. Gives nothing when the agent does not say which call it is. */
export function scriptOrigin(metadata: unknown, code: string): ScriptOrigin | undefined {
  if (!Value.Check(Metadata, metadata)) return undefined;
  const call = metadata["claudecode/toolUseId"] ?? metadata.callId;
  if (call !== undefined) return { call };
  const session = metadata["ai.opencode/sessionID"];
  return session === undefined ? undefined : { session, code };
}

/** The program that runs the agent and shows its chat. It shows the calls of a script and can wake the agent. */
export class AgentProgram {
  private constructor(private readonly socketPath: string) {}

  /** Gives nothing when the agent runs without such a program. */
  static ofEnvironment(): AgentProgram | undefined {
    const socket = process.env[SOCKET_VARIABLE];
    return socket === undefined || socket === "" ? undefined : new AgentProgram(socket);
  }

  post(path: "/calls" | "/notices", message: unknown): Promise<SocketAnswer> {
    return postToSocket(this.socketPath, path, message, AbortSignal.timeout(ANSWER_LIMIT_MS));
  }
}
