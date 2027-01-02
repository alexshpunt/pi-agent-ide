import { rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { logDiagnostic } from "#src/api/diagnostic-log.ts";
import type { CallState } from "#src/codemode/call-state.ts";
import { preparePrivateDirectory } from "#src/core/private-socket.ts";
import { type ChangedFile, diffText } from "./diff-text.ts";
import { type AfterCall, pluginAddress, pluginDirectory } from "./plugin-address.ts";

/** Calls whose hook did not come, for example because the user switched the hooks off. */
const MAX_CALLS = 20;

const BUSY_CHECK_MS = 1000;

const Notice = Type.Object({ text: Type.String() });
const FinishedCall = Type.Object({ call: Type.String(), takesNews: Type.Boolean() });
const NextNewsRequest = Type.Object({ onlyWhileBusy: Type.Boolean() });
/** The details of a nested call that saved files. */
const SavedFiles = Type.Object({
  results: Type.Array(
    Type.Object({
      path: Type.String(),
      created: Type.Boolean(),
      before: Type.String(),
      after: Type.String(),
    }),
  ),
});

/**
 * The part of the Claude Code plugin in the MCP server. The background process of the chat gives it
 * the news, as it gives them to Circus, and the hooks of the plugin take them to Claude Code:
 *
 * - after a call of `codemode`, with the diff of the call
 * - after a turn, when the hook waits for news. Its end wakes the agent.
 */
export class PluginServer {
  readonly #changes = new Map<string, Map<string, ChangedFile>>();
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
  static async start(isBusy: () => Promise<boolean>): Promise<PluginServer> {
    const plugin = new PluginServer(pluginAddress(process.ppid), isBusy);
    await preparePrivateDirectory(pluginDirectory());
    // Claude Code can start the server again, and a server that was killed leaves its file.
    if (process.platform !== "win32") await rm(plugin.address, { force: true });
    const server = http.createServer((request, response) => {
      plugin.#answer(request, response).catch((error: unknown) => {
        logDiagnostic("codemode", error);
        response.writeHead(400).end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(plugin.address, resolve);
    });
    removeAtExit(plugin.address);
    return plugin;
  }

  /** Remembers the files that a nested call of the script changed. */
  callChanged(script: string, { result, status }: CallState): void {
    const details = result?.details;
    if (status === "in_progress" || !Value.Check(SavedFiles, details)) return;
    const files = this.#changes.get(script) ?? new Map<string, ChangedFile>();
    this.#changes.set(script, files);
    for (const { path: file, created, before, after } of details.results) {
      const first = files.get(file);
      files.set(file, {
        path: shortPath(file),
        before: first === undefined ? (created ? null : before) : first.before,
        after,
      });
    }
    const [oldest] = this.#changes.keys();
    if (this.#changes.size > MAX_CALLS && oldest !== undefined) this.#changes.delete(oldest);
  }

  async #answer(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const message = await json(request);
    if (request.url === "/notices") {
      if (!this.#hasHooks) {
        response.writeHead(503).end();
        return;
      }
      this.#news.push(Value.Parse(Notice, message).text);
      response.writeHead(202).end();
      this.#wake();
    } else if (request.url === "/after-call") {
      this.#hasHooks = true;
      const { call, takesNews } = Value.Parse(FinishedCall, message);
      const diff = diffText([...(this.#changes.get(call)?.values() ?? [])]);
      this.#changes.delete(call);
      const answer: AfterCall = { diff, news: takesNews ? this.#takeNews() : "" };
      response.end(JSON.stringify(answer));
    } else if (request.url === "/next-news") {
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

/** The next server of the same Claude Code can already listen there, with a file of its own. */
function removeAtExit(address: string): void {
  if (process.platform === "win32") return;
  const { ino } = statSync(address);
  process.once("exit", () => {
    if (statSync(address, { throwIfNoEntry: false })?.ino === ino) rmSync(address, { force: true });
  });
}

function shortPath(file: string): string {
  const folder = `${process.cwd()}${path.sep}`;
  return file.startsWith(folder) ? file.slice(folder.length) : file;
}
