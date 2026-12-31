import { open } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";

import type { ScriptResult } from "#src/codemode/run-script.ts";
import type { CodexScript } from "./code-mode-host.ts";

/** Codex writes the call of a script at the same time as it starts the script. */
const SEARCHES = 20;
const SEARCH_WAIT_MS = 50;
/** The call is one of the last lines. */
const ROLLOUT_TAIL_BYTES = 1024 * 1024;

const Turn = Type.Object({
  method: Type.Union([Type.Literal("turn/started"), Type.Literal("turn/completed")]),
  params: Type.Object({ threadId: Type.String(), turn: Type.Object({ id: Type.String() }) }),
});
const Thread = Type.Object({
  id: Type.String(),
  path: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
const ThreadNews = Type.Union([
  Type.Object({ result: Type.Object({ thread: Thread }) }),
  Type.Object({ params: Type.Object({ thread: Thread }) }),
]);

/** A call that a script makes. */
const NestedItem = Type.Object({
  method: Type.TemplateLiteral("item/${string}"),
  params: Type.Union([
    Type.Object({ itemId: Type.String({ pattern: "^exec-" }) }),
    Type.Object({
      item: Type.Object({
        id: Type.String({ pattern: "^exec-" }),
        type: Type.Union([
          Type.Literal("mcpToolCall"),
          Type.Literal("dynamicToolCall"),
          Type.Literal("webSearch"),
        ]),
      }),
    }),
  ]),
});

export interface ItemMessage {
  readonly method: "item/started" | "item/completed";
  readonly params: object;
}

interface ShownScript {
  readonly threadId: string;
  readonly turnId: string;
  readonly item: object;
  readonly startedAtMs: number;
}

/**
 * Codex tells its client nothing about scripts. This adds each script to its messages as a call of
 * the MCP tool `codemode`, which clients show with the code and the result.
 */
export class ScriptItems {
  /** The turn that runs now, by thread. */
  readonly #turns = new Map<string, string>();
  /** The files of the threads. */
  readonly #rollouts = new Map<string, string>();
  readonly #threads = new Map<string, string>();
  readonly #running = new Set<ShownScript>();

  /** `write` sends a message to the client of Codex. */
  constructor(private readonly write: (message: ItemMessage) => void) {}

  /**
   * Hears each message of Codex before the client gets it, and gives whether the client needs it.
   * A client shows the calls of a script inside of the script, so it must not get them twice.
   */
  heard(line: string): boolean {
    if (line.includes('"exec-') && Value.Check(NestedItem, JSON.parse(line))) return false;
    // The history of a chat can come in one long line, and most lines are of no interest.
    if (!/"turn\/(?:started|completed)"|"thread":\s*\{/u.test(line)) return true;
    const message: unknown = JSON.parse(line);
    if (Value.Check(ThreadNews, message)) {
      const { id, path } = "result" in message ? message.result.thread : message.params.thread;
      if (typeof path === "string") this.#rollouts.set(id, path);
    }
    if (!Value.Check(Turn, message)) return true;
    const { threadId, turn } = message.params;
    if (message.method === "turn/started") this.#turns.set(threadId, turn.id);
    else {
      this.#turns.delete(threadId);
      // The client takes nothing more for this turn.
      for (const shown of this.#running)
        if (shown.turnId === turn.id)
          this.#end(shown, text("The script still ran at the end of the turn."));
    }
    return true;
  }

  /** Shows the script until its result is there. */
  async show(script: CodexScript, result: Promise<ScriptResult>): Promise<void> {
    const startedAtMs = Date.now();
    const threadId = await this.#threadOf(script);
    const turnId = threadId === undefined ? undefined : this.#turns.get(threadId);
    if (threadId === undefined || turnId === undefined) return;
    const item = {
      type: "mcpToolCall",
      id: script.callId,
      server: "axi",
      tool: "codemode",
      arguments: { code: script.code },
    };
    const shown = { threadId, turnId, item, startedAtMs };
    this.#running.add(shown);
    this.write({
      method: "item/started",
      params: {
        threadId,
        turnId,
        startedAtMs,
        item: { ...item, status: "inProgress", result: null, error: null, durationMs: null },
      },
    });
    const ended = await result.catch((error: unknown) => text((error as Error).message));
    this.#end(shown, ended);
  }

  #end(shown: ShownScript, { content, isError }: ScriptResult): void {
    if (!this.#running.delete(shown)) return;
    const { threadId, turnId, startedAtMs, item } = shown;
    const completedAtMs = Date.now();
    this.write({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        completedAtMs,
        item: {
          ...item,
          status: isError ? "failed" : "completed",
          result: { content, structuredContent: null, _meta: null },
          error: null,
          durationMs: completedAtMs - startedAtMs,
        },
      },
    });
  }

  /** Codex does not tell in which thread a script runs. Several can run with subagents. */
  async #threadOf({ session, callId }: CodexScript): Promise<string | undefined> {
    for (let search = 0; search < SEARCHES; search++) {
      const known = this.#threads.get(session) ?? (await this.#searchThread(callId));
      if (known !== undefined) {
        this.#threads.set(session, known);
        return known;
      }
      await delay(SEARCH_WAIT_MS);
    }
    return undefined;
  }

  async #searchThread(callId: string): Promise<string | undefined> {
    const [first, ...others] = this.#turns.keys();
    if (others.length === 0) return first;
    for (const threadId of this.#turns.keys()) {
      const rollout = this.#rollouts.get(threadId);
      if (rollout !== undefined && (await endOf(rollout)).includes(callId)) return threadId;
    }
    return undefined;
  }
}

function text(message: string): ScriptResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

async function endOf(file: string): Promise<string> {
  try {
    await using handle = await open(file);
    const { size } = await handle.stat();
    const start = Math.max(0, size - ROLLOUT_TAIL_BYTES);
    const { buffer, bytesRead } = await handle.read({
      buffer: Buffer.alloc(size - start),
      position: start,
    });
    return buffer.toString("utf8", 0, bytesRead);
  } catch {
    // Codex makes the file at the first turn.
    return "";
  }
}
