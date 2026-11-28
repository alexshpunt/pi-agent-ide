/** A message of a model request or a session branch; only the fields recall reads. */
export interface TurnMessage {
  readonly role: string;
  readonly content?: unknown;
  readonly timestamp?: number;
  readonly stopReason?: string;
}

export interface BranchEntry {
  readonly type: string;
  readonly message?: TurnMessage;
  readonly customType?: string;
  readonly data?: unknown;
}

export function textOf(message: TurnMessage | undefined): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as { type?: string; text?: string }[])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

// Pi Chrono puts the message time first; Herdr appends the local paths of pasted images.
const timestampMarker = /^\[\d{4}-\d\d-\d\dT[\d:.]+Z\]\n?/u;
const attachmentPaths = /\n*Attached image paths:\n(?:- .*(?:\n|$))*$/u;

/** The user's own text: without Pi Chrono's timestamp marker and Herdr's image-path list. */
export function cleanText(text: string): string {
  return text.replace(timestampMarker, "").replace(attachmentPaths, "").trim();
}

/** The text of the last assistant reply on a session branch that ended normally. */
export function lastAssistantReply(branch: readonly BranchEntry[]): string {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    const message = entry.type === "message" ? entry.message : undefined;
    if (message?.role !== "assistant") continue;
    if (message.stopReason === "error" || message.stopReason === "aborted") continue;
    const text = textOf(message);
    if (text.trim()) return text;
  }
  return "";
}

/**
 * Where each looked-up input sits in a model request: the index of the user message it became.
 * Matches newest first, so repeated texts map to distinct messages. Unmatched inputs (changed
 * by another extension before delivery) get no index.
 */
export function placeInputs<T extends { readonly text: string }>(
  inputs: readonly T[],
  messages: readonly TurnMessage[],
): Map<T, number> {
  const places = new Map<T, number>();
  let limit = messages.length;
  for (const input of [...inputs].reverse()) {
    for (let i = limit - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role !== "user") continue;
      const text = cleanText(textOf(message));
      if (text === input.text || text.includes(input.text)) {
        places.set(input, i);
        limit = i;
        break;
      }
    }
  }
  return places;
}

export interface SavedPointer {
  readonly address: string;
  readonly kind: string;
  readonly summary: string;
}

/**
 * Pointers saved on a session branch, keyed by the timestamp of the user message they were found for.
 * Entries look like { timestamp, pointers: [{ address, summary, kind }] }.
 */
export function savedPointers(
  branch: readonly BranchEntry[],
  customType: string,
): Map<number, SavedPointer[]> {
  const saved = new Map<number, SavedPointer[]>();
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== customType) continue;
    const { timestamp, pointers } = (entry.data ?? {}) as {
      timestamp?: unknown;
      pointers?: unknown;
    };
    if (
      typeof timestamp === "number" &&
      Number.isFinite(timestamp) &&
      Array.isArray(pointers) &&
      pointers.length > 0
    ) {
      saved.set(timestamp, pointers as SavedPointer[]);
    }
  }
  return saved;
}

/** The messages with a pointer message right after each user message that has saved pointers. */
export function withPointers<M extends TurnMessage, P>(
  messages: M[],
  saved: ReadonlyMap<number, SavedPointer[]>,
  pointerMessage: (pointers: SavedPointer[], user: M) => P,
): (M | P)[] {
  if (saved.size === 0) return messages;
  const result: (M | P)[] = [];
  for (const message of messages) {
    result.push(message);
    const pointers =
      message.role === "user" && message.timestamp !== undefined
        ? saved.get(message.timestamp)
        : undefined;
    if (pointers) result.push(pointerMessage(pointers, message));
  }
  return result;
}
