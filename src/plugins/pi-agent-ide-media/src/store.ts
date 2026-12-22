import type { BudgetAudio, BudgetFrame } from "./budget.ts";

export interface StoredMediaClip {
  readonly callId: string;
  readonly routeKey: string;
  readonly frames: readonly BudgetFrame[];
  readonly audio: BudgetAudio | null;
}

export function providerCallId(toolCallId: string): string {
  return toolCallId.split("|")[0] ?? toolCallId;
}

/** Media lives only in this in-memory store; the session stores only the text receipt. */
export class MediaStore {
  readonly #clips = new Map<string, StoredMediaClip[]>();

  add(clip: StoredMediaClip): void {
    const existing = this.#clips.get(clip.callId);
    if (existing) existing.push(clip);
    else this.#clips.set(clip.callId, [clip]);
  }

  get(callId: string): readonly StoredMediaClip[] | undefined {
    return this.#clips.get(callId);
  }

  entries(): ReadonlyMap<string, readonly StoredMediaClip[]> {
    return this.#clips;
  }

  get size(): number {
    return this.#clips.size;
  }

  clear(): void {
    this.#clips.clear();
  }

  delete(callId: string): void {
    this.#clips.delete(callId);
  }
}
