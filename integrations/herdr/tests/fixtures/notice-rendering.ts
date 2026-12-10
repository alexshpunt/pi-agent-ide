import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import herdr from "../../src/index.ts";

export default async function fixture(pi: ExtensionAPI) {
  await herdr(pi);
  pi.registerTool({
    name: "notice_fixture",
    label: "Notice fixture",
    description: "Emit stored notice fixtures.",
    parameters: Type.Object({}),
    async execute() {
      for (const customType of [
        "herdr-replica",
        "herdr-ownership",
        "herdr-agents-wait",
        "herdr-recovery",
      ]) {
        pi.sendMessage(
          {
            customType,
            content: `legacy-marker-${customType}`,
            display: true,
            details: {
              name: `legacy-marker-${customType}`,
              target: { terminal: `legacy-marker-${customType}` },
              agents: [`legacy-marker-${customType}`],
            },
          },
          { triggerTurn: false },
        );
        pi.sendMessage(
          { customType, content: `new-marker-${customType}`, display: false },
          { triggerTurn: false },
        );
      }
      pi.sendMessage(
        { customType: "unrelated-fixture", content: "visible-control-marker", display: true },
        { triggerTurn: false },
      );
      return { content: [{ type: "text", text: "Fixture emitted." }], details: {} };
    },
  });
}
