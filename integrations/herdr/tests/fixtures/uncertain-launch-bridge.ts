import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import herdr from "../../src/index.ts";

export default async function fixture(pi: ExtensionAPI) {
  pi.events.on("herdr:bridge", (request: unknown) => {
    (request as { provide(api: unknown): void }).provide({
      version: 1,
      async command(name: string) {
        if (name === "agent.subagent") return { outcome: "unknown", terminal: "fixture/t1" };
        if (name === "agent.replicate") return { outcome: "unknown", terminal: "fixture/t2" };
        if (name === "agent.restore") return { outcome: "unknown", terminal: "fixture/t3" };
        if (name === "agent.parked")
          return { items: [{ id: "pk-12345678", name: "worker", state: "parked", relation: "subagent", parkedAt: 1, task: "test", child: { session: "child", sessionFile: "/tmp/child.jsonl", folder: "/tmp", model: "p/m" } }] };
        throw new Error(`Unexpected command: ${name}`);
      },
    });
  });
  await herdr(pi);
}
