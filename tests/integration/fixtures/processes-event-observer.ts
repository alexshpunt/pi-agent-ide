import { appendFileSync } from "node:fs";
import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Record every `agent-ide:processes` payload as one JSON line in the workspace. */
export default function observeProcesses(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "request_processes",
    label: "Request processes",
    description: "Subscribe late and request the current process snapshot.",
    parameters: Type.Object({}),
    async execute() {
      pi.events.on("agent-ide:processes", (payload) => {
        appendFileSync(
          path.join(process.cwd(), "late-process-events.jsonl"),
          `${JSON.stringify(payload)}\n`,
        );
      });
      pi.events.emit("agent-ide:processes:request", { version: 1 });
      return { content: [{ type: "text", text: "Requested" }], details: {} };
    },
  });
  pi.events.on("agent-ide:processes", (payload) => {
    appendFileSync(path.join(process.cwd(), "process-events.jsonl"), `${JSON.stringify(payload)}\n`);
  });
}
