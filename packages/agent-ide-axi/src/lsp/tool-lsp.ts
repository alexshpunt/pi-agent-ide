import type { Host, ToolResult } from "agent-ide-host";
import { scriptResult } from "pi-agent-resource";
import { registerScriptFunction, type ScriptReply } from "pi-agent-text-editor/api/codemode-script";
import { Type } from "typebox";

import { LspRequests } from "./lsp-request.ts";
import type { LspManagerProvider } from "./manager-provider.ts";
import { lspDeclaration } from "./lsp-declaration.build-time.ts";
import { lspInputSource } from "./lsp-input.build-time.ts";

const lspSchema = Type.Object(
  { method: Type.String({ minLength: 1 }), params: Type.Optional(Type.Unknown()) },
  { additionalProperties: false },
);

/** Registers `lsp(method, params)`: requests of the Language Server Protocol from a script. */
export function registerLspTool(host: Host, managerFor: LspManagerProvider): void {
  const requests = new LspRequests(managerFor);
  host.registerTool({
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
    description: lspDeclaration,
    parameters: lspSchema,
    outputSchema: {},
    async execute(_id, request, signal, _onUpdate, context): Promise<ToolResult<unknown>> {
      try {
        return replyWith({ result: (await requests.send(request, context.cwd, signal)) ?? null });
      } catch (error) {
        signal?.throwIfAborted();
        return replyWith({ failed: error instanceof Error ? error.message : String(error) });
      }
    },
  });
  registerScriptFunction(host, "lsp", lspInputSource);
}

function replyWith(reply: ScriptReply): ToolResult<unknown> {
  const text = "failed" in reply ? reply.failed : JSON.stringify(reply.result);
  return scriptResult(reply, text, {});
}
