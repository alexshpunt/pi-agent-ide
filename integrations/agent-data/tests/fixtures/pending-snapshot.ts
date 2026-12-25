import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Test extension: a tool that collects the `agent:pending-work` items the way a consumer such as
 * Herdr does (one synchronous snapshot) and returns them as JSON.
 */
export default function pendingSnapshot(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "pending_snapshot",
    label: "Pending snapshot",
    description: "Collect the agent:pending-work items of this session.",
    parameters: Type.Object({}),
    async execute() {
      const items: unknown[] = [];
      pi.events.emit("agent:pending-work", { version: 1, add: (item: unknown) => items.push(item) });
      return { content: [{ type: "text", text: JSON.stringify(items) }], details: { items } };
    },
  });
}
