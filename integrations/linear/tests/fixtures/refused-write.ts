import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectTextEditorPlugin, TEXT_EDITOR_API_VERSION, TEXT_EDITOR_PROTOCOL } from "pi-agent-ide/api/text-editor";
import { connectLinearOperationReceipts, createLinearOperationHandlers } from "#linear/operation-actions.ts";
import type { LinearOperationBackend } from "#linear/operation-backend.ts";

const properties = (names: string[]) => ({
  type: "object",
  properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
});

/** A backend that refuses every issue save for its own reason, without a real Linear workspace. */
export default async function refusedWrite(pi: ExtensionAPI): Promise<void> {
  const backend: LinearOperationBackend = {
    capabilities: async () => [
      { name: "get_issue", inputSchema: properties(["id"]), annotations: { readOnlyHint: true } },
      {
        name: "save_issue",
        inputSchema: {
          type: "object",
          properties: {
            ...properties(["id", "state", "title", "team"]).properties,
            labels: { type: "array", items: { type: "string" } },
          },
        },
        annotations: {},
      },
    ],
    async invoke(workspace, operation, input) {
      if (operation === "get_issue") {
        const id = String(input.id);
        const data = { id, identifier: id, title: "Example", status: "Todo" };
        return { workspace, operation, effect: "applied", data };
      }
      // Saves stay in flight together, so parallel refusals overlap.
      await new Promise((done) => setTimeout(done, 300));
      const labels = Array.isArray(input.labels) ? input.labels : undefined;
      const refusal = labels
        ? `Could not find label "${String(labels[0])}"`
        : input.state === "No-reason"
          ? undefined
          : `Could not find state "${String(input.state)}"`;
      return {
        workspace,
        operation,
        effect: "not-applied",
        error: "LINEAR_OPERATION_VALIDATION_FAILED",
        ...(refusal === undefined ? {} : { refusal }),
      };
    },
  };
  const handlers = createLinearOperationHandlers(backend, () => {});
  connectLinearOperationReceipts(pi);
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
