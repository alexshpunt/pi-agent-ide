import { access, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

// Hold the second model response open so controls run while the real agent is streaming.
export default function taskSummaryProvider(pi) {
  let requests = 0;
  pi.registerProvider("task-summary-fixture", {
    api: "anthropic-messages",
    baseUrl: "https://fixture.invalid",
    apiKey: "fixture",
    models: [{ id: "model", name: "Fixture", reasoning: false, input: ["text"],
      contextWindow: 32768, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      const current = requests++;
      const call = current === 0
        ? { type: "toolCall", id: "bind", name: "bind_task", arguments: { action: "bind", task: process.env.TASK_SUMMARY_TASK } }
        : undefined;
      const content = call ? [call] : [{ type: "text", text: "Complete." }];
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: call ? "toolUse" : "stop", content,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const stream = createAssistantMessageEventStream();
      void (async () => {
        await writeFile(`${process.env.TASK_SUMMARY_REQUESTS}/${current}.json`, JSON.stringify(context));
        stream.push({ type: "start", partial: message });
        if (call) {
          stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
        } else {
          await writeFile(process.env.TASK_SUMMARY_BUSY, "busy");
          while (!(await access(process.env.TASK_SUMMARY_GATE).then(() => true, () => false))) await delay(25);
          stream.push({ type: "text_start", contentIndex: 0, partial: message });
          stream.push({ type: "text_delta", contentIndex: 0, delta: "Complete.", partial: message });
          stream.push({ type: "text_end", contentIndex: 0, content: "Complete.", partial: message });
        }
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
      })().catch((error) => {
        stream.push({ type: "error", reason: "error", error: { ...message, stopReason: "error", errorMessage: String(error) } });
        stream.end();
      });
      return stream;
    },
  });
}
