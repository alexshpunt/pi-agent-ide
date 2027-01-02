import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import manifest from "#package.json" with { type: "json" };
import type { AgentHooks } from "#src/agent-hooks/agent-hooks.ts";
import { ClaudeCodeHooks } from "#src/agent-hooks/claude-code/claude-code-hooks.ts";
import { CodexHooks } from "#src/agent-hooks/codex/codex-hooks.ts";
import {
  AgentProgram,
  type ScriptOrigin,
  scriptOrigin,
  SOCKET_VARIABLE,
} from "#src/codemode/agent-program.ts";
import type { CallState } from "#src/codemode/call-state.ts";
import { CODE_SCHEMA, SCRIPT_TOOL } from "#src/codemode/script-tool.ts";
import type { AgentTools } from "#src/mcp-servers/agent-server.ts";
import { agentEntry } from "#src/mcp-servers/servers-file.ts";
import { callReporter } from "./call-reporter.ts";
import { chatForAgent } from "./chat-client.ts";
import { describeInProcess } from "./describe-command.ts";

/** Agents stop a call when they hear nothing for some time. */
const PROGRESS_MS = 10_000;

const TOOL: Omit<Tool, "description"> = {
  name: SCRIPT_TOOL,
  inputSchema: CODE_SCHEMA,
  // Without this, Claude Code hides the tool until the model searches for it.
  _meta: { "anthropic/alwaysLoad": true },
};

export interface McpOptions {
  /** The agent whose hooks bring the news to the model and the diffs to the user. */
  readonly hooks: "claude-code" | "codex" | undefined;
}

/**
 * Serves the tool on the standard input and output. The answer to `tools/list` does not wait for
 * a chat: Codex continues without the tools of a slow server.
 */
export async function serveMcp(options: McpOptions): Promise<void> {
  // Circus already wakes the agent and shows the diffs.
  const hooks =
    AgentProgram.ofEnvironment() === undefined
      ? await startHooks(options.hooks, () => chat.isBusy())
      : undefined;
  const reporterFor = hooks === undefined ? callReporter : () => undefined;
  // The background process of the chat gives its news to this address.
  if (hooks !== undefined) process.env[SOCKET_VARIABLE] = hooks.address;
  const chat = chatForAgent({ alone: hooks !== undefined });
  const news = AgentProgram.ofEnvironment() === undefined ? "results" : "messages";
  const description = describeInProcess(news);
  // Claude Code reserves the name `ide` and hides the tools of a server with this name.
  const server = new Server(
    { name: "axi", version: manifest.version },
    { capabilities: { tools: {} } },
  );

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
      const reporter = reporterFor(origin);
      const onCall = (state: CallState) => {
        reporter?.report(state);
        if (origin !== undefined && "call" in origin) hooks?.callChanged(origin.call, state);
      };
      try {
        await hooks?.scriptStarts?.(params._meta);
        const { content, isError } = await chat.run(code, {
          signal,
          origin,
          agent: agentTools(origin),
          onCall: reporter === undefined && hooks === undefined ? undefined : onCall,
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

function startHooks(
  agent: McpOptions["hooks"],
  isBusy: () => Promise<boolean>,
): Promise<AgentHooks> | undefined {
  if (agent === "claude-code") return ClaudeCodeHooks.start(isBusy);
  return agent === "codex" ? CodexHooks.start() : undefined;
}

function agentTools(origin: ScriptOrigin | undefined): AgentTools | undefined {
  const entry = agentEntry();
  if (entry === undefined) return undefined;
  return { entry, session: origin && "session" in origin ? origin.session : undefined };
}

function failure(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
