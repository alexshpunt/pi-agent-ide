import { appendFileSync } from "node:fs";
import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Published = { processes: { address: string }[] };

/**
 * Stand in for an outside controller: when `shell:watcher` shows up in `agent-ide:processes`, ask
 * for it to end with `agent-ide:kill` off the model's turn, then ask again for an address that was
 * never held. Every published list and kill result is one JSON line in the workspace.
 */
export default function driveKill(pi: ExtensionAPI): void {
  const record = (kind: string, payload: unknown) =>
    appendFileSync(
      path.join(process.cwd(), "kill-events.jsonl"),
      `${JSON.stringify({ kind, payload })}\n`,
    );
  let asked = false;
  pi.events.on("agent-ide:processes", (payload) => {
    record("processes", payload);
    if (asked || !(payload as Published).processes.some((p) => p.address === "shell:watcher"))
      return;
    asked = true;
    setTimeout(() => {
      pi.events.emit("agent-ide:kill", { version: 1, address: "shell:watcher" });
      pi.events.emit("agent-ide:kill", { version: 1, address: "shell:never-held" });
    }, 200);
  });
  pi.events.on("agent-ide:kill-result", (payload) => record("kill-result", payload));
}
