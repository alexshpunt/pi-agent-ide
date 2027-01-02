import type http from "node:http";
import { Type } from "typebox";
import { Value } from "typebox/value";

import type { AfterCall, AgentHooks } from "#src/agent-hooks/agent-hooks.ts";
import { ChangedFiles } from "#src/agent-hooks/changed-files.ts";
import { hookAddress, listenForHooks } from "#src/agent-hooks/hook-socket.ts";
import { logDiagnostic } from "#src/api/diagnostic-log.ts";
import type { CallState } from "#src/codemode/call-state.ts";
import { type CodexPlace, sessionAddress } from "./address.ts";
import { queueMessage } from "./queue-message.ts";

const Notice = Type.Object({ text: Type.String() });
const FinishedCall = Type.Object({
  call: Type.String(),
  place: Type.Object({
    home: Type.Optional(Type.String()),
    npmPackage: Type.Optional(Type.String()),
  }),
});
const TurnEnd = Type.Object({ stopped: Type.Boolean() });
const Metadata = Type.Object({ sessionId: Type.String() });

/**
 * The part of the hooks for Codex in the MCP server. The background process of the chat gives it the
 * news, and they reach Codex in one of these ways:
 *
 * - after a script, with its diff
 * - at the end of a turn, which then goes on
 * - later as a queued message, which starts a turn
 */
export class CodexHooks implements AgentHooks {
  readonly address = hookAddress(`codex-server-${process.pid}`);
  readonly #changes = new ChangedFiles();
  #news: string[] = [];
  #session: string | undefined;
  #turnRuns = false;
  /** Only a hook tells it. Without hooks, the news must come with the result of the next script. */
  #place: CodexPlace | undefined;

  private constructor() {}

  static async start(): Promise<CodexHooks> {
    const hooks = new CodexHooks();
    await listenForHooks(hooks.address, hooks.#answer);
    return hooks;
  }

  async scriptStarts(metadata: unknown): Promise<void> {
    this.#turnRuns = true;
    if (!Value.Check(Metadata, metadata) || metadata.sessionId === this.#session) return;
    this.#session = metadata.sessionId;
    try {
      await listenForHooks(sessionAddress(this.#session), this.#answer);
    } catch (error) {
      // The script works without the hooks.
      logDiagnostic("codemode", error);
    }
  }

  callChanged(script: string, state: CallState): void {
    this.#changes.add(script, state);
  }

  readonly #answer = async (
    path: string | undefined,
    message: unknown,
    response: http.ServerResponse,
  ): Promise<void> => {
    if (path === "/notices") {
      const taken = await this.#takeNotice(Value.Parse(Notice, message).text);
      response.writeHead(taken ? 202 : 503).end();
    } else if (path === "/after-call") {
      const { call, place } = Value.Parse(FinishedCall, message);
      this.#place = place;
      const answer: AfterCall = { diff: this.#changes.takeDiff(call), news: this.#takeNews() };
      response.end(JSON.stringify(answer));
    } else if (path === "/turn-ended") {
      const news = Value.Parse(TurnEnd, message).stopped ? "" : this.#takeNews();
      this.#turnRuns = news !== "";
      response.end(news);
    } else {
      response.writeHead(404).end();
    }
  };

  async #takeNotice(text: string): Promise<boolean> {
    if (this.#place === undefined || this.#session === undefined) return false;
    if (this.#turnRuns) {
      this.#news.push(text);
      return true;
    }
    // News can wait here since the user stopped a turn.
    const waiting = this.#news;
    this.#news = [];
    const news = [...waiting, text].join("\n\n");
    // Codex shows it as a message of the user.
    const message = `Agent IDE, not the user, sends this message:\n\n${news}`;
    const taken = await queueMessage(this.#session, message, this.#place).catch(
      (error: unknown) => {
        logDiagnostic("codemode", error);
        return false;
      },
    );
    if (!taken) this.#news = [...waiting, ...this.#news];
    return taken;
  }

  #takeNews(): string {
    const news = this.#news.join("\n\n");
    this.#news = [];
    return news;
  }
}
