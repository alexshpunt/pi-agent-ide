/** What the `lsp` tool answers to the function that runs in the Codemode sandbox. */
export type LspReply = { readonly result: unknown } | { readonly failed: string };

interface Request {
  readonly method: string;
  readonly params?: unknown;
}

/**
 * Creates `lsp` inside the Codemode sandbox. Its source text is injected into scripts, so it must
 * stay self-contained: it may not use anything declared outside its own body.
 */
export function createSandboxLsp(call: (request: Request) => Promise<LspReply | null>) {
  return async (method: string, params?: unknown): Promise<unknown> => {
    // The frame of `lsp` itself comes first. The script needs the line that called it.
    const frames = (new Error("").stack ?? "").split("\n").filter((line) => /^\s*at /u.test(line));
    if (typeof method !== "string")
      throw new TypeError('Call lsp(method, params), such as lsp("textDocument/definition", {…}).');
    const reply = await call({ method, params });
    if (reply !== null && "result" in reply) return reply.result;
    const error = new Error(reply === null ? `${method} failed.` : reply.failed);
    // As in every QuickJS stack, the message is not a part of it.
    error.stack = frames.slice(1).join("\n");
    throw error;
  };
}
