import { once } from "node:events";
import path from "node:path";

import spawn from "cross-spawn";

import type { CodexPlace } from "./address.ts";

/** Windows allows 32,767 characters for a whole command. */
const MAX_CHARACTERS = 24_000;
const LIMIT_MS = 30_000;

/** Gives the text to a session of Codex. A session that waits for the user starts a turn. */
export async function queueMessage(
  session: string,
  message: string,
  { home, npmPackage }: CodexPlace,
): Promise<boolean> {
  // On Windows, the command of an npm package is a batch file, and it cuts the text at the first line end.
  const [program, ...first] =
    npmPackage === undefined
      ? ["codex"]
      : [process.execPath, path.join(npmPackage, "bin", "codex.js")];
  const text =
    message.length > MAX_CHARACTERS ? `${message.slice(0, MAX_CHARACTERS)}\n[cut]` : message;
  const child = spawn(program, [...first, "queue", "--thread", session, "--message", text], {
    env: { ...process.env, ...(home === undefined ? {} : { CODEX_HOME: home }) },
    stdio: "ignore",
    windowsHide: true,
    timeout: LIMIT_MS,
  });
  const [code] = (await once(child, "exit")) as [number | null];
  return code === 0;
}
