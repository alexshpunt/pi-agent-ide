import { appendFileSync } from "node:fs";
import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Record every `agent-ide:processes` payload as one JSON line in the workspace. */
export default function observeProcesses(pi: ExtensionAPI): void {
  pi.events.on("agent-ide:processes", (payload) => {
    appendFileSync(path.join(process.cwd(), "process-events.jsonl"), `${JSON.stringify(payload)}\n`);
  });
}
