/** What a tool answers to its function in the Codemode sandbox. */
export type ScriptReply = { readonly result: unknown } | { readonly failed: string };

/**
 * Creates a function of the Codemode sandbox that calls a tool and throws when the call failed.
 * Its source text is injected into scripts, so it must stay self-contained: it may not use anything
 * declared outside its own body.
 */
export function createSandboxFunction(
  name: string,
  call: (input: unknown) => Promise<ScriptReply | null>,
  input: (...args: readonly unknown[]) => unknown,
) {
  return async (...args: readonly unknown[]): Promise<unknown> => {
    // The frame of this function comes first. The script needs the line that called it.
    const frames = (new Error("").stack ?? "").split("\n").filter((line) => /^\s*at /u.test(line));
    const reply = await call(input(...args));
    if (reply !== null && "result" in reply) return reply.result;
    const error = new Error(reply === null ? `${name} failed.` : reply.failed);
    // As in every QuickJS stack, the message is not a part of it.
    error.stack = frames.slice(1).join("\n");
    throw error;
  };
}
