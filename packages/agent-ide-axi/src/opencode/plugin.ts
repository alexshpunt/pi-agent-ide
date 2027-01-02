import { randomUUID } from "node:crypto";
import type http from "node:http";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { hookAddress, listenForHooks } from "#src/agent-hooks/hook-socket.ts";
import { AgentProgram, SOCKET_VARIABLE } from "#src/codemode/agent-program.ts";
import type { ChatClient } from "#src/codemode/process/chat-client.ts";
import type { ScriptResult } from "#src/codemode/run-script.ts";
import { CODE_SCHEMA, SCRIPT_TOOL } from "#src/codemode/script-tool.ts";
import { chatClient, VERSION } from "#src/program/chat-client.ts";
import { describeInProcess } from "#src/program/describe-command.ts";
import type { OpenCodePlugin, PluginContext, ToolContent, ToolEditor } from "./plugin-api.ts";

/** OpenCode runs in Bun, and the programs of this package need Node.js. */
const NODE = ["node"] as const;
/** The tools of OpenCode for the same work. With two sets of tools, a model often takes the old one. */
const REPLACED_TOOLS = new Set([
  "bash",
  "shell",
  "read",
  "write",
  "edit",
  "patch",
  "apply_patch",
  "grep",
  "glob",
  "list",
]);
/** OpenCode has these many tools for scripts only. They are for sessions and automations. */
const SCRIPT_NAMESPACES = /^(?:opencode|automation)(?:\.|$)/u;

const Notice = Type.Object({
  script: Type.Object({ session: Type.String() }),
  text: Type.String(),
});
const Input = Type.Object({ code: Type.String() });

/** Gives OpenCode the tool for scripts, and wakes its agent when something happens later. */
const plugin: OpenCodePlugin = {
  id: "agent-ide",
  async setup(context) {
    // Circus brings the tool itself.
    if (AgentProgram.ofEnvironment() !== undefined) return undefined;
    const cwd = context.location.directory;
    const main =
      VERSION === "source"
        ? import.meta.resolve("#src/program/main.ts")
        : new URL("main.js", import.meta.url);
    const program = { node: NODE[0], args: [fileURLToPath(main)], cwd };
    const [description, notices] = await Promise.all([
      describeInProcess("messages", "usual", program),
      listenForNotices(context),
    ]);

    const env = { ...process.env, [SOCKET_VARIABLE]: notices.address };
    const chats = new Map<string, ChatClient>();
    const chatOf = (session: string) => {
      const chat =
        chats.get(session) ??
        chatClient(`opencode ${session}`, { node: NODE, env, cwd, single: true });
      chats.set(session, chat);
      return chat;
    };
    await context.tool.transform((tools) => {
      replaceTools(tools);
      tools.add({
        name: SCRIPT_TOOL,
        description,
        input: CODE_SCHEMA,
        options: { codemode: false },
        async execute(input, { sessionID, signal }) {
          const { code } = Value.Parse(Input, input);
          const origin = { session: sessionID, code };
          return { content: toolContent(await chatOf(sessionID).run(code, { signal, origin })) };
        },
      });
    });
    return () => void notices.server.close();
  },
};

export default plugin;

/** The start of the news in one line. The first line can be the heading of a list. */
function summary(news: string): string {
  const [first = "", second = ""] = news.split("\n");
  return first.endsWith(":") ? `${first} ${second.replace(/^- /u, "")}` : first;
}

/**
 * Removes the tools that the scripts replace. OpenCode also has `execute` for scripts as long as a tool
 * is only for scripts. A model mixes the two up, so the model calls the other tools directly.
 */
function replaceTools(tools: ToolEditor): void {
  for (const { id, options } of tools.list()) {
    if (REPLACED_TOOLS.has(id) || SCRIPT_NAMESPACES.test(options?.namespace ?? ""))
      tools.remove(id);
    else if (options?.codemode !== false)
      tools.update(id, (tool) => {
        tool.options = { ...options, codemode: false };
      });
  }
}

/** The background processes of the chats give their news to this address. */
async function listenForNotices({
  session,
}: PluginContext): Promise<{ readonly address: string; readonly server: http.Server }> {
  const address = hookAddress(`opencode-${randomUUID()}`);
  const server = await listenForHooks(address, async (_path, message, response) => {
    const { script, text } = Value.Parse(Notice, message);
    await session.synthetic({ sessionID: script.session, text, description: summary(text) });
    response.writeHead(202).end();
  });
  return { address, server };
}

function toolContent({ content, isError }: ScriptResult): readonly ToolContent[] {
  if (isError)
    throw new Error(content.map((item) => (item.type === "text" ? item.text : "")).join("\n"));
  return content.map((item) =>
    item.type === "text"
      ? item
      : { type: "file", mime: item.mimeType, uri: `data:${item.mimeType};base64,${item.data}` },
  );
}
