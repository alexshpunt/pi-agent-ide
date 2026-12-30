import http from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { logDiagnostic } from "#src/api/diagnostic-log.ts";
import type { CallState } from "#src/codemode/call-state.ts";

/** The socket of the program that shows the calls, such as the agent host of Circus. */
const SOCKET_VARIABLE = "CODEMODE_CALLS_SOCKET";
/** The program does not know the call of the script yet. */
const NOT_YET = 409;
const FIRST_WAIT_MS = 100;
const LONGEST_WAIT_MS = 5_000;
/** The agent tells the program about its call at the same time, or as soon as somebody opens the chat. */
const UNKNOWN_SCRIPT_LIMIT_MS = 60_000;
/** The program can restart, for example for an update. */
const NO_PROGRAM_LIMIT_MS = 10 * 60_000;
const ANSWER_LIMIT_MS = 30_000;

/** How the program finds the call that runs a script: by its ID, or by its text in a session. */
type Script = { readonly call: string } | { readonly session: string; readonly code: string };

const Metadata = Type.Object({
  "claudecode/toolUseId": Type.Optional(Type.String()),
  // Codex.
  callId: Type.Optional(Type.String()),
  "ai.opencode/sessionID": Type.Optional(Type.String()),
});
const Answer = Type.Object({ call: Type.String() });

export interface CallReporter {
  report(state: CallState): void;
  /** The script is over, so no call of it runs any more. */
  end(): void;
}

/**
 * Tells the program around the agent what a script does. Gives nothing when there is no such
 * program, or when the agent does not say which call runs the script. `metadata` is the `_meta` of
 * the call.
 */
export function callReporter(metadata: unknown, code: string): CallReporter | undefined {
  const socket = process.env[SOCKET_VARIABLE];
  const script = scriptOf(metadata, code);
  return socket === undefined || socket === "" || script === undefined
    ? undefined
    : new SocketReporter(socket, script);
}

function scriptOf(metadata: unknown, code: string): Script | undefined {
  if (!Value.Check(Metadata, metadata)) return undefined;
  const call = metadata["claudecode/toolUseId"] ?? metadata.callId;
  if (call !== undefined) return { call };
  const session = metadata["ai.opencode/sessionID"];
  return session === undefined ? undefined : { session, code };
}

/** Sends one state after another. The script never waits for this and does not fail from it. */
class SocketReporter implements CallReporter {
  /** The newest state of each call that the program does not have yet, in the order of the calls. */
  readonly #waiting = new Map<string, CallState>();
  readonly #running = new Map<string, CallState>();
  #script: Script;
  #sends = false;

  constructor(
    private readonly socketPath: string,
    script: Script,
  ) {
    this.#script = script;
  }

  report(state: CallState): void {
    if (state.status === "in_progress") this.#running.set(state.id, state);
    else this.#running.delete(state.id);
    this.#waiting.set(state.id, state);
    if (!this.#sends) void this.#sendAll();
  }

  end(): void {
    for (const state of [...this.#running.values()])
      this.report({
        ...state,
        status: "cancelled",
        durationMs: Date.now() - Date.parse(state.startedAt),
      });
  }

  async #sendAll(): Promise<void> {
    this.#sends = true;
    try {
      await this.#sendWaiting();
    } catch (error) {
      // The program does not know the script, so it does not need the other calls either.
      this.#waiting.clear();
      logDiagnostic("codemode", error);
    } finally {
      this.#sends = false;
    }
  }

  async #sendWaiting(): Promise<void> {
    let lastSuccess = Date.now();
    let wait = FIRST_WAIT_MS;
    for (;;) {
      const [state] = this.#waiting.values();
      if (state === undefined) return;
      const { status, body } = await this.#post(state);
      const isShown = status === 200;
      // The program refuses only this state, for example because its texts are too long.
      const isRefused = status >= 400 && status < 500 && status !== NOT_YET;
      if (isShown || isRefused) {
        // Two scripts can have the same text, so the program looks for the call only once.
        if (isShown) this.#script = { call: Value.Parse(Answer, JSON.parse(body)).call };
        else logDiagnostic("codemode", new Error(`A call is not shown: ${status} ${body}`));
        // A newer state can wait in its place now.
        if (this.#waiting.get(state.id) === state) this.#waiting.delete(state.id);
        lastSuccess = Date.now();
        wait = FIRST_WAIT_MS;
        continue;
      }
      if (
        Date.now() - lastSuccess >=
        (status === NOT_YET ? UNKNOWN_SCRIPT_LIMIT_MS : NO_PROGRAM_LIMIT_MS)
      )
        throw new Error(`Nobody shows the calls of a script: ${status} ${body}`);
      await delay(wait);
      wait = Math.min(wait * 2, LONGEST_WAIT_MS);
    }
  }

  /** The status is 0 when no program answers. */
  async #post(call: CallState): Promise<{ readonly status: number; readonly body: string }> {
    const message = JSON.stringify({ folder: process.cwd(), script: this.#script, call });
    try {
      return await new Promise((resolve, reject) => {
        const request = http.request({
          socketPath: this.socketPath,
          method: "POST",
          path: "/calls",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(message),
          },
          signal: AbortSignal.timeout(ANSWER_LIMIT_MS),
        });
        request.once("error", reject);
        request.once("response", (response) => {
          text(response).then(
            (body) => resolve({ status: response.statusCode ?? 0, body }),
            reject,
          );
        });
        request.end(message);
      });
    } catch (error) {
      return { status: 0, body: (error as Error).message };
    }
  }
}
