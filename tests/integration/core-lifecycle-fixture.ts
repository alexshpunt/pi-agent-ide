import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { HerdrTerminal } from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";

/** Drive reload between scripted agent turns and retain the actual issued shell reference. */
export default function coreLifecycleFixture(pi: ExtensionAPI): void {
  pi.registerCommand("core-lifecycle", {
    description: "Exercise a terminal across reload.",
    async handler(_args, ctx) {
      const settled = new Promise<void>((resolve) => {
        const remove = pi.on("agent_settled", () => {
          remove();
          resolve();
        });
      });
      pi.sendUserMessage("Start the terminal.", { deliverAs: "followUp" });
      await settled;
      const client = await HerdrTerminal.connect();
      if (!client) throw new Error("Core was unavailable before reload");
      try {
        const list = await client.call("terminal.list", { all: true });
        await writeFile(path.join(ctx.cwd, "core-lifecycle-before.json"), JSON.stringify(list));
      } finally {
        client.close();
      }
      await ctx.reload();
    },
  });
  pi.on("resources_discover", async (event) => {
    if (event.reason !== "reload") return;
    await writeFile(path.join(event.cwd, "core-lifecycle-reloaded"), "reload");
    pi.sendUserMessage("Use the retained terminal.", { deliverAs: "followUp" });
  });
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolCallId !== "live") return;
    const output = event.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    const reference = /\bshell:[a-f0-9]+\b/u.exec(output)?.[0];
    if (!reference) throw new Error("Terminal result has no session reference");
    await writeFile(path.join(ctx.cwd, "core-lifecycle-reference"), reference);
  });
  pi.on("tool_call", async (event, ctx) => {
    if (!("path" in event.input) || event.input.path !== "lifecycle:live") return;
    event.input.path = await readFile(path.join(ctx.cwd, "core-lifecycle-reference"), "utf8");
  });
}
