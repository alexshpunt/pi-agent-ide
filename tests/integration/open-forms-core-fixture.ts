import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { HerdrTerminal } from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";

const first = {
  flowId: "tool:first",
  title: "First",
  questions: 2,
  background: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};
const second = {
  flowId: "tool:second",
  title: "Second",
  questions: 1,
  background: false,
  createdAt: "2026-01-01T00:00:01.000Z",
};

/** A producer of the documented event contract, without requiring pi-agent-ask. */
export default function openFormsFixture(pi: ExtensionAPI): void {
  let snapshot = { version: 1, forms: [first] };
  let requests = 0;
  pi.events.on("agent:open-forms:request", (data) => {
    if ((data as { version?: number }).version !== 1) return;
    requests++;
    pi.events.emit("agent:open-forms", snapshot);
  });
  pi.registerTool({
    name: "open_forms_core_probe",
    label: "Open forms Core probe",
    description: "Exercise form metadata against Core.",
    parameters: Type.Object({}),
    async execute(_id, _args, _signal, _update, ctx) {
      const client = await HerdrTerminal.connect();
      if (!client) throw new Error("Core connection unavailable");
      const observed: Array<string | null> = [];
      try {
        const capture = async (expected: typeof snapshot | null) => {
          const deadline = Date.now() + 10_000;
          let value: string | null;
          do {
            const list = (await client.call("terminal.list", { all: true })) as {
              terminals: Array<{ address: string; labels?: Record<string, string> }>;
            };
            const terminal = list.terminals.find(
              (item) => item.address === process.env.HC_TERMINAL_ID,
            );
            if (!terminal) throw new Error("Test terminal missing from Core");
            value = terminal.labels?.["pi.ask.open"] ?? null;
            if (value === (expected === null ? null : JSON.stringify(expected))) {
              observed.push(value);
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
          } while (Date.now() < deadline);
          throw new Error(`Unexpected Core label: ${value}; expected ${JSON.stringify(expected)}`);
        };
        await capture(snapshot); // Recovered on session_start through the request event.
        snapshot = { version: 1, forms: [first, second] };
        pi.events.emit("agent:open-forms", snapshot);
        await capture(snapshot);
        snapshot = { version: 1, forms: [second] };
        pi.events.emit("agent:open-forms", snapshot);
        await capture(snapshot);
        snapshot = { version: 1, forms: [] };
        pi.events.emit("agent:open-forms", snapshot);
        await capture(null);
        await writeFile(
          path.join(ctx.cwd, "open-forms-result.json"),
          JSON.stringify({ requests, observed }),
        );
      } finally {
        client.close();
      }
      return { content: [{ type: "text" as const, text: "Core snapshots captured" }], details: {} };
    },
  });
}
