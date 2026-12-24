import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectTextEditorPlugin, TEXT_EDITOR_API_VERSION, TEXT_EDITOR_PROTOCOL } from "pi-agent-ide/api/text-editor";
import { connectLinearOperationReceipts, createLinearOperationHandlers } from "#linear/operation-actions.ts";
import type { LinearOperationBackend } from "#linear/operation-backend.ts";
import { createLinearRefusals } from "#linear/refusals.ts";

const properties = (names: string[]) => ({
  type: "object",
  properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
});

/** A backend that refuses every issue save for its own reason, without a real Linear workspace. */
export default async function refusedWrite(pi: ExtensionAPI): Promise<void> {
  const backend: LinearOperationBackend = {
    capabilities: async () => [
      { name: "get_issue", inputSchema: properties(["id"]), annotations: { readOnlyHint: true } },
      { name: "save_issue", inputSchema: properties(["id", "state", "title"]), annotations: {} },
    ],
    async invoke(workspace, operation, input) {
      if (operation === "get_issue") {
        const data = { id: "issue-1", identifier: "ENG-1", title: "Example", status: "Todo" };
        return { workspace, operation, effect: "applied", data };
      }
      return {
        workspace,
        operation,
        effect: "not-applied",
        error: "LINEAR_OPERATION_VALIDATION_FAILED",
        refusal: `Could not find state "${String(input.state)}"`,
      };
    },
  };
  const refusals = createLinearRefusals();
  const handlers = createLinearOperationHandlers(backend, () => {}, refusals);
  connectLinearOperationReceipts(pi, refusals);
  await connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: "refused-write-proof",
    setup(api) {
      api.addResolver({ resolver: handlers.fields.resolver, priority: -500 });
      api.tool("write").addSemanticHandler(handlers.write);
    },
  });
}
