import { appendFile, access, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerReloadAll } from "../../src/reload-all.ts";

export default function fixture(pi: ExtensionAPI): void {
  registerReloadAll(pi);
  if (process.env.RESTART_MARKER) {
    pi.events.on("agent:pending-work", (data: unknown) => {
      const request = data as { add(item: { kind: string; summary: string }): void };
      if (process.env.WORK_GATE && !existsSync(process.env.WORK_GATE)) request.add({ kind: "shell", summary: "fixture background work" });
    });
    pi.events.on("teleport:restart-api", (data: unknown) => {
      const request = data as { provide(api: { version: 1; restart(input: { requestId: string; resultFile: string; beforeVersion: string }): Promise<void> }): void };
      request.provide({ version: 1, restart: async (input) => {
        await appendFile(process.env.RESTART_MARKER!, "restart\n");
        const temp = `${input.resultFile}.tmp`;
        await writeFile(temp, JSON.stringify({ requestId: input.requestId, ok: true, beforeVersion: input.beforeVersion, afterVersion: "fixture" }));
        await rename(temp, input.resultFile);
      } });
    });
  }
  // Contract stub: scheduling and the startup gate belong to pi-reload-self, not the transport.
  const shared = globalThis as typeof globalThis & { fixtureReloadId?: string };
  let context: import("@earendil-works/pi-coding-agent").ExtensionContext;
  let pending: string | undefined;
  let prompts = 0;
  let reply: ((value: { status: "reloading" | "pending" | "blocked"; diagnostics?: string[] }) => void) | undefined;
  const dispatch = () => pi.sendUserMessage("/fixture-reload", { expandPromptTemplates: true });
  pi.events.on("pi-reload-self:request", (data: unknown) => {
    if (process.env.RELOAD_MODE === "unavailable") return;
    const request = data as { requestId: string; accept(): void; reply: NonNullable<typeof reply> };
    request.accept();
    if (process.env.RELOAD_MODE === "blocked") { request.reply({ status: "blocked", diagnostics: ["fixture startup failure"] }); return; }
    pending = request.requestId;
    if (!context.isIdle() || prompts) { request.reply({ status: "pending" }); return; }
    reply = request.reply;
    dispatch();
  });
  pi.registerCommand("fixture-reload", { description: "Fixture safe reload", async handler(_args, ctx) {
    if (!pending) return;
    if (!ctx.isIdle() || prompts) { reply?.({ status: "pending" }); reply = undefined; return; }
    shared.fixtureReloadId = pending; pending = undefined;
    reply?.({ status: "reloading" }); reply = undefined;
    await ctx.reload();
  } });
  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    if (shared.fixtureReloadId) { pi.events.emit("pi-reload-self:outcome", { requestId: shared.fixtureReloadId, status: "reloaded" }); delete shared.fixtureReloadId; }
  });
  pi.on("agent_settled", (_event, ctx) => { if (pending && ctx.isIdle() && !prompts) dispatch(); });
  pi.on("ui_prompt_start", () => { prompts++; });
  pi.on("ui_prompt_end", (_event, ctx) => { prompts--; if (pending && ctx.isIdle() && !prompts) setImmediate(dispatch); });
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
