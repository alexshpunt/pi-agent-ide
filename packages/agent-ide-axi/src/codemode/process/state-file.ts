import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";

import type { ChatState } from "#src/codemode/chat.ts";

export function readChatState(file: string): ChatState | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ChatState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Synchronous, so that the state is complete before the process ends or another one starts. */
export function writeChatState(file: string, state: ChatState): void {
  const staging = `${file}.${randomUUID()}.tmp`;
  writeFileSync(staging, JSON.stringify(state), { mode: 0o600 });
  renameSync(staging, file);
}
