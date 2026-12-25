import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectReadPlugin } from "pi-agent-read/api/connect-plugin";
import {
  READ_API_VERSION,
  READ_PROTOCOL,
  type ReadPlugin,
} from "pi-agent-read/api/plugin-protocol";

export default async function oversizedResource(pi: ExtensionAPI): Promise<void> {
  pi.on("tool_call", (event, context) => {
    if (
      event.toolName !== "read" ||
      (event.input as { path?: string }).path !== "raw:fixture-latest"
    ) return;
    const entry = context.sessionManager.getBranch().findLast(
      (item) => item.type === "message" && item.message.role === "toolResult" &&
        item.message.toolCallId === "page",
    );
    const content = entry?.type === "message" && entry.message.role === "toolResult"
      ? entry.message.content
      : [];
    const displayed = content.find((block) => block.type === "text");
    const match = displayed?.type === "text"
      ? /("raw:[^"\n]+") [^\n]*?offset=(\d+)[^\n]*?limit=(\d+)/u.exec(displayed.text)
      : null;
    if (match === null) throw new Error("Missing displayed byte recovery");
    (event.input as { path: string }).path = JSON.parse(match[1] ?? "") as string;
  });
  const plugin = {
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
    id: "oversized-resource-fixture",
    setup(api) {
      api.addHandler({
        stage: "pre-read",
        handler(context) {
          const source = context.request.path;
          if (source !== "fixture:page" && source !== "fixture:next")
            return { kind: "continue", context };
          return {
            kind: "return",
            result: {
              content: [{
                type: "text",
                text: source === "fixture:page"
                  ? `Lines 1-1:\n${"x".repeat(65_536)}\nNext: fixture:next`
                  : "following page",
              }],
              details: { source, resolvedBy: "fixture" },
            },
          };
        },
      });
    },
  } satisfies ReadPlugin;
  await connectReadPlugin(pi, plugin);
}
