import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import { AgentProgram, type ScriptOrigin, scriptOrigin } from "#src/codemode/agent-program.ts";
import { SCRIPT_TOOL } from "#src/codemode/script-tool.ts";
import type { AgentTools } from "#src/mcp-servers/agent-server.ts";
import { agentEntry } from "#src/mcp-servers/servers-file.ts";
import { callReporter } from "./call-reporter.ts";
import { chatClient, terminalChat } from "./chat-client.ts";
import { describeInProcess } from "./describe-command.ts";

/** Agents stop a call when they hear nothing for some time. */
const PROGRESS_MS = 10_000;

const TOOL: Omit<Tool, "description"> = {
  name: SCRIPT_TOOL,
  inputSchema: {
    type: "object",
    properties: {
      code: { type: "string", description: "The script: the body of an async function." },
    },
    required: ["code"],
    additionalProperties: false,
  },
  // Without this, Claude Code hides the tool until the model searches for it.
  _meta: { "anthropic/alwaysLoad": true },
};

/**
 * Serves the tool on the standard input and output. The answer to `tools/list` does not wait for
 * a chat: Codex continues without the tools of a slow server.
 */
export async function serveMcp(): Promise<void> {
  // Without a terminal of Circus, each server belongs to one chat of its agent.
  const terminal = terminalChat();
  const chat =
    terminal === undefined
      ? chatClient(`server ${randomUUID()}`, { single: true })
      : chatClient(terminal);
  const news = AgentProgram.ofEnvironment() === undefined ? "results" : "messages";
  const description = describeInProcess(news);
  // Claude Code reserves the name `ide` and hides the tools of a server with this name.
  const server = new Server({ name: "axi", version: "0.7.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ ...TOOL, description: await description }],
  }));
  server.setRequestHandler(
    CallToolRequestSchema,
    async ({ params }, { signal, sendNotification }): Promise<CallToolResult> => {
      const code = params.arguments?.code;
      if (params.name !== SCRIPT_TOOL || typeof code !== "string")
        return failure(`The only tool is ${SCRIPT_TOOL}, with the text \`code\` as its input.`);

      const progressToken = params._meta?.progressToken;
      let progress = 0;
      const report = () => {
        if (progressToken === undefined) return;
        const notification = { progressToken, progress: ++progress };
        // A client that is gone needs no progress.
        sendNotification({ method: "notifications/progress", params: notification }).catch(
          () => undefined,
        );
      };
      const timer = setInterval(report, PROGRESS_MS);
      const origin = scriptOrigin(params._meta, code);
      const reporter = callReporter(origin);
      try {
        const { content, isError } = await chat.run(code, {
          signal,
          origin,
          agent: agentTools(origin),
          onCall: reporter && ((state) => reporter.report(state)),
        });
        return { content: [...content], isError };
      } catch (error) {
        return failure((error as Error).message);
      } finally {
        clearInterval(timer);
        reporter?.end();
      }
    },
  );
  await server.connect(new StdioServerTransport());
  // The end of the input is the end of the agent. Its scripts stop with this process.
  process.stdin.once("end", () => process.exit(0));
}

function agentTools(origin: ScriptOrigin | undefined): AgentTools | undefined {
  const entry = agentEntry();
  if (entry === undefined) return undefined;
  return { entry, session: origin && "session" in origin ? origin.session : undefined };
}

function failure(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
