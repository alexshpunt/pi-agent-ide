import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Drive a real command reload only after public terminal tools finish their first agent turn. */
export default function registerTerminalReloadFixture(pi: ExtensionAPI): void {
  pi.registerCommand("terminal-lifecycle", {
    description: "Reload after retaining completed and live terminal resources.",
    async handler(_args, ctx) {
      const settled = new Promise<void>((resolve) => {
        const remove = pi.on("agent_settled", () => {
          remove();
          resolve();
        });
      });
      pi.sendUserMessage("Create local, remote and live terminal sessions.", {
        deliverAs: "followUp",
      });
      await settled;
      await ctx.reload();
    },
  });
  pi.on("resources_discover", async (event) => {
    if (event.reason !== "reload") return;
    await writeFile(
      path.join(event.cwd, "terminal-reloaded.json"),
      JSON.stringify({ reason: event.reason }),
    );
    pi.sendUserMessage("Read the retained terminal sessions.", {
      deliverAs: "followUp",
    });
  });
}
