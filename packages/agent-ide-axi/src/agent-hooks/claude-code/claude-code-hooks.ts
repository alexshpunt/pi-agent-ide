import type http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";

import type { AfterCall, AgentHooks } from "#src/agent-hooks/agent-hooks.ts";
import { ChangedFiles } from "#src/agent-hooks/changed-files.ts";
import { listenForHooks } from "#src/agent-hooks/hook-socket.ts";
import type { CallState } from "#src/codemode/call-state.ts";
import { pluginAddress } from "./address.ts";

const BUSY_CHECK_MS = 1000;

const Notice = Type.Object({ text: Type.String() });
const FinishedCall = Type.Object({ call: Type.String(), takesNews: Type.Boolean() });
const NextNewsRequest = Type.Object({ onlyWhileBusy: Type.Boolean() });

/**
 * The part of the Claude Code plugin in the MCP server. The background process of the chat gives it
 * the news, as it gives them to Circus, and the hooks of the plugin take them to Claude Code:
 *
 * - after a call of `codemode`, with the diff of the call
 * - after a turn, when the hook waits for news. Its end wakes the agent.
 */
export class ClaudeCodeHooks implements AgentHooks {
  readonly #changes = new ChangedFiles();
  #news: string[] = [];
  /** The hook that waits. */
  #waiting: http.ServerResponse | undefined;
  /** Without hooks, the news must come with the result of the next script. */
  #hasHooks = false;

  private constructor(
    readonly address: string,
    private readonly isBusy: () => Promise<boolean>,
  ) {}

  /** `isBusy` tells whether something runs in the chat that can bring news. */
  static async start(isBusy: () => Promise<boolean>): Promise<ClaudeCodeHooks> {
    const plugin = new ClaudeCodeHooks(pluginAddress(process.ppid), isBusy);
    await listenForHooks(plugin.address, (path, message, response) =>
      plugin.#answer(path, message, response),
    );
    return plugin;
  }

  callChanged(script: string, state: CallState): void {
    this.#changes.add(script, state);
  }

  async #answer(
    path: string | undefined,
    message: unknown,
    response: http.ServerResponse,
  ): Promise<void> {
    if (path === "/notices") {
      if (!this.#hasHooks) {
        response.writeHead(503).end();
        return;
      }
      this.#news.push(Value.Parse(Notice, message).text);
      response.writeHead(202).end();
      this.#wake();
    } else if (path === "/after-call") {
      this.#hasHooks = true;
      const { call, takesNews } = Value.Parse(FinishedCall, message);
      const diff = this.#changes.takeDiff(call);
      const answer: AfterCall = { diff, news: takesNews ? this.#takeNews() : "" };
      response.end(JSON.stringify(answer));
    } else if (path === "/next-news") {
      await this.#waitForNews(response, Value.Parse(NextNewsRequest, message).onlyWhileBusy);
    } else {
      response.writeHead(404).end();
    }
  }

  async #waitForNews(response: http.ServerResponse, onlyWhileBusy: boolean): Promise<void> {
    // The hook of an earlier turn can still wait, and one is enough.
    this.#waiting?.writeHead(204).end();
    this.#waiting = undefined;
    if (!this.#hasHooks) {
      // No script ran, so there is nothing to wait for.
      response.writeHead(204).end();
      return;
    }
    this.#waiting = response;
    response.once("close", () => {
      if (this.#waiting === response) this.#waiting = undefined;
    });
    this.#wake();
    if (!onlyWhileBusy) return;
    while (this.#waiting === response) {
      // The news of a finished command comes before the chat is not busy any more.
      if (!(await this.isBusy()) && this.#waiting === response) {
        this.#waiting = undefined;
        response.writeHead(204).end();
      }
      await delay(BUSY_CHECK_MS);
    }
  }

  #wake(): void {
    const waiting = this.#waiting;
    if (waiting === undefined || this.#news.length === 0) return;
    this.#waiting = undefined;
    waiting.end(this.#takeNews());
  }

  #takeNews(): string {
    const news = this.#news.join("\n\n");
    this.#news = [];
    return news;
  }
}
