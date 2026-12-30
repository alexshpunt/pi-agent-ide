import { chatClient } from "./chat-client.ts";

/** Nobody needs the background process after the check. */
const IDLE_MS = 1000;

/**
 * Runs a script with a command in a background process of its own and gives the exit code. The program
 * around the agent asks this before it takes the own tools of the agent away.
 */
export async function runCheckCommand(): Promise<number> {
  const script = 'return (await bash("echo works")).output';
  try {
    const { content, isError } = await chatClient("check", { idleMs: IDLE_MS }).run(script);
    const text = content.map((item) => (item.type === "text" ? item.text.trim() : "")).join("\n");
    if (!isError && text === "works") return 0;
    throw new Error(`The script of the check gave: ${text}`);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
}
