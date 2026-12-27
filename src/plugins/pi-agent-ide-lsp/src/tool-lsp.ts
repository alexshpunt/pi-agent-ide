import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  declareScriptFunction,
  isGlobalCall,
  isToolCallAsFunction,
  prepareScript,
} from "pi-agent-text-editor/api/codemode-script";
import { toolCallHeader } from "pi-agent-tool-ui";
import { Type } from "typebox";

import { LspRequests } from "./lsp-request.ts";
import type { LspManagerProvider } from "./manager-provider.ts";
import type { LspReply } from "./sandbox-lsp.ts";
import { sandboxLspSource } from "./sandbox-lsp-source.build-time.ts";

const lspSchema = Type.Object(
  { method: Type.String({ minLength: 1 }), params: Type.Optional(Type.Unknown()) },
  { additionalProperties: false },
);

/** Registers `lsp(method, params)`: requests of the Language Server Protocol from a script. */
export function registerLspTool(pi: ExtensionAPI, managerFor: LspManagerProvider): void {
  const requests = new LspRequests(managerFor);
  pi.registerTool({
    name: "lsp",
    label: "lsp",
    exposure: "codemode",
    namespace: {
      name: "ide_lsp",
      description: "Send Language Server Protocol requests to the language servers of the project.",
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      'Global function lsp(method, params): sends a Language Server Protocol request to the server of the document and returns its result. Servers and open documents are managed for you, and uri can be a path. Example: const change = await lsp("textDocument/rename", { textDocument: { uri: "src/a.ts" }, position: { line: 11, character: 16 }, newName: "total" }); await edit(change).',
    parameters: lspSchema,
    renderCall: ({ method }, theme, context) =>
      toolCallHeader(
        context.lastComponent,
        {
          tool: "lsp",
          primary: { text: method, color: "accent", truncate: "end" },
          expanded: context.expanded,
        },
        theme,
      ),
    async execute(_id, request, signal, _onUpdate, context): Promise<AgentToolResult<unknown>> {
      try {
        return replyWith({ result: (await requests.send(request, context.cwd, signal)) ?? null });
      } catch (error) {
        signal?.throwIfAborted();
        return replyWith({ failed: error instanceof Error ? error.message : String(error) });
      }
    },
  });
  declareScriptFunction(pi, "lsp");
  pi.on("tool_call", (event) => {
    if (event.toolName !== "codemode" || typeof event.input.code !== "string") return;
    if (pi.getAllTools().some(({ name, exposure }) => name === "lsp" && exposure !== "hidden"))
      event.input.code = withLspFunction(event.input.code);
  });
}

/** Makes `lsp(method, params)` available in a script that calls it, and lets it throw. */
function withLspFunction(script: string): string {
  return prepareScript(script, (calls) => {
    const toolCalls = calls.filter((call) => isToolCallAsFunction(call, "lsp"));
    if (toolCalls.length === 0 && !calls.some((call) => isGlobalCall(call, "lsp")))
      return undefined;
    const source = JSON.stringify(`(${sandboxLspSource})`);
    return {
      setup: `globalThis.lsp=(0,eval)(${source})(request=>tools.lsp(request));`,
      changes: toolCalls.map(({ callee }) => ({ from: callee.start, to: callee.end, text: "lsp" })),
    };
  });
}

function replyWith(reply: LspReply): AgentToolResult<unknown> {
  const text = "failed" in reply ? reply.failed : JSON.stringify(reply.result);
  return {
    content: [{ type: "text", text }],
    details: {},
    structuredContent: { status: "success", data: { reply }, errors: [] },
  } as AgentToolResult<unknown>;
}
