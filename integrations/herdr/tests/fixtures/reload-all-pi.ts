import { appendFile, access } from "node:fs/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerReloadAll } from "../../src/reload-all.ts";

export default function fixture(pi: ExtensionAPI): void {
  registerReloadAll(pi);
  pi.registerCommand("fixture-ask", { description: "Fixture", async handler(_args, ctx) { await ctx.ui.input("Fixture prompt"); } });
  pi.on("session_start", async () => { await appendFile(process.env.RELOAD_MARKER!, "start\n"); });
  pi.registerProvider("reload-fixture", {
    baseUrl: "http://localhost", apiKey: "fixture", api: "openai-completions",
    models: [{ id: "model", name: "Fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "text", text: "Complete busy output" }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() };
      void (async () => {
        stream.push({ type: "start", partial: message });
        await appendFile(process.env.BUSY_MARKER!, "busy\n");
        while (true) { try { await access(process.env.RELEASE_GATE!); break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); } }
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      })();
      return stream;
    },
  });
}
