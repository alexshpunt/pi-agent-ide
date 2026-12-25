import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { logDiagnostic } from "pi-agent-ide/api/diagnostic-log";
import { oneLine } from "./timeline.ts";
import type { HerdrService } from "./service.ts";

/** Event-bus name of a user action taken in this agent's mini GUI. */
export const USER_ACTION_EVENT = "herdr:user-action";

/** Payload of the `herdr:user-action` event. */
export interface UserAction {
  readonly version: 1;
  readonly action: "stop" | "send" | "kill";
  /** The turn a stop ended, as the mini GUI names it. */
  readonly turn?: string | number;
  /** The message a send gave the agent. */
  readonly text?: string;
  /** The held process a kill ended, such as `shell:<name>`. */
  readonly address?: string;
}

const MAX_TEXT = 500;

/** The action a payload carries, or undefined when it is not a well-formed version 1 action. */
export function parseUserAction(payload: unknown): UserAction | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const { version, action, turn, text, address } = payload as Record<string, unknown>;
  if (version !== 1) return undefined;
  const optionalTurn =
    typeof turn === "string" || typeof turn === "number" ? { turn } : ({} as { turn?: never });
  if (action === "stop") return { version, action, ...optionalTurn };
  if (action === "send")
    return typeof text === "string" && text.trim() ? { version, action, text } : undefined;
  if (action === "kill")
    return typeof address === "string" && address.trim() ? { version, action, address } : undefined;
  return undefined;
}

/** What the user did, as one tagged message to the owner reads it. `name` is this agent. */
export function userActionText(name: string, { action, turn, text, address }: UserAction): string {
  if (action === "stop")
    return `User stopped ${name}'s turn${turn === undefined ? "" : ` ${turn}`} from its mini GUI.`;
  if (action === "send")
    return `User sent ${name} a message from its mini GUI: ${oneLine(text ?? "").slice(0, MAX_TEXT)}`;
  return `User killed ${address} in ${name} from its mini GUI.`;
}

/**
 * Tell this agent's owner what the user did in the mini GUI. Notices go out one at a time in the
 * order the events came, so the owner reads them in that order. With no owner, a notice is dropped
 * with a log line; a failed delivery is logged and never thrown at the emitter.
 */
export function registerUserActions(
  pi: Pick<ExtensionAPI, "events">,
  service: HerdrService,
  log: (line: string) => void = logDiagnostic,
  isAttended?: () => boolean,
): void {
  let queue: Promise<void> = Promise.resolve();
  const notify = async (action: UserAction): Promise<void> => {
    if (isAttended?.()) return;
    const owner = await service.ownerAddress();
    if (!owner) {
      log(`Herdr: dropped the user's ${action.action} notice: this agent has no owner.`);
      return;
    }
    const text = userActionText(await service.selfName(), action);
    try {
      // The path a helper's `write` to its owner's herdr: address uses, so the message carries the
      // helper's sender tag and starts a turn of the owner.
      await service.send(owner, text);
    } catch (error) {
      log(
        `Herdr: could not tell ${owner} about the user's ${action.action}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  pi.events.on(USER_ACTION_EVENT, (payload: unknown) => {
    const action = parseUserAction(payload);
    if (!action) {
      log("Herdr: ignored a malformed herdr:user-action event.");
      return;
    }
    if (isAttended?.()) return;
    queue = queue.then(() => notify(action)).catch(() => undefined);
  });
}
