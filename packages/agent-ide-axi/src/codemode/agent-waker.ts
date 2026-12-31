import { setTimeout as delay } from "node:timers/promises";
import type { HostMessage } from "agent-ide-host";

/**
 * New errors in a file, the end of a background command and a line that the agent asked for. Other messages ask for nothing that
 * is worth a new turn, so they only come along.
 */
const WAKING_TYPES: ReadonlySet<string> = new Set([
  "ide-diagnostics",
  "terminal-completion",
  "terminal-text",
]);
/** Messages that come close together wake the agent once. */
const COLLECT_MS = 500;
const LONGEST_WAIT_MS = 5_000;
/** The program can restart, or does not know the call of the script yet. */
const LIMIT_MS = 60_000;

/** Gives messages to the agent without a script. Returns false when nobody can take them now. */
export type WakeAgent = (messages: readonly HostMessage[]) => Promise<boolean>;

export interface WaitingMessages {
  takeMessages(): readonly HostMessage[];
  returnMessages(messages: readonly HostMessage[]): void;
}

/**
 * Sends the messages that come after a script. The result of a script takes them when one runs,
 * and the next result has them when nobody takes them here.
 */
export class AgentWaker {
  #works = false;

  constructor(
    private readonly waiting: WaitingMessages,
    private readonly wake: WakeAgent,
    private readonly runsScript: () => boolean,
    private readonly onError: (error: unknown) => void,
  ) {}

  /** Whether messages are on their way. */
  get works(): boolean {
    return this.#works;
  }

  messageCame({ customType }: HostMessage): void {
    if (this.#works || !WAKING_TYPES.has(customType)) return;
    this.#works = true;
    this.#sendAll()
      .catch(this.onError)
      .finally(() => {
        this.#works = false;
      });
  }

  async #sendAll(): Promise<void> {
    let wait = COLLECT_MS;
    let deadline = Date.now() + LIMIT_MS;
    while (Date.now() < deadline) {
      await delay(wait);
      if (this.runsScript()) return;
      const messages = this.waiting.takeMessages();
      if (!messages.some(({ customType }) => WAKING_TYPES.has(customType))) {
        this.waiting.returnMessages(messages);
        return;
      }
      if (await this.wake(messages)) {
        wait = COLLECT_MS;
        deadline = Date.now() + LIMIT_MS;
      } else {
        this.waiting.returnMessages(messages);
        wait = Math.min(wait * 2, LONGEST_WAIT_MS);
      }
    }
  }
}
