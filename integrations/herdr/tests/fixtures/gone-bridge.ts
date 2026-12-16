import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import herdr from "../../src/index.ts";

/** An App and Core fixture whose helper can disappear without the owner calling park. */
export default async function fixture(pi: ExtensionAPI) {
  let owner = "";
  let alive = false;
  let verified = false;
  let server: Server | undefined;
  let directory = "";
  const sockets = new Set<Socket>();
  const previous = { id: process.env.HC_TERMINAL_ID, socket: process.env.HC_TERMINAL_SOCKET };
  pi.on("session_start", async (_event, ctx) => {
    owner = ctx.sessionManager.getSessionId();
    directory = await mkdtemp(path.join(tmpdir(), "herdr-gone-integration-"));
    const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(directory)}` : path.join(directory, "core.sock");
    server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      socket.once("data", (bytes) => {
        const request = JSON.parse(bytes.toString()) as { params: { terminal?: string } };
        const reply = !alive && request.params.terminal
          ? { jsonrpc: "2.0", id: 1, error: { code: -32000, data: { kind: "not_found" } } }
          : { jsonrpc: "2.0", id: 1, result: { seq: 1, terminals: alive ? [{ address: "t7", state: "live", status: { state: "working" } }] : [] } };
        socket.write(`${JSON.stringify(reply)}\n`);
      });
    });
    await new Promise<void>((resolve) => server!.listen(endpoint, resolve));
    process.env.HC_TERMINAL_ID = "t1";
    process.env.HC_TERMINAL_SOCKET = endpoint;
  });
  pi.on("session_shutdown", async () => {
    for (const socket of sockets) socket.destroy();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
    if (previous.id === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = previous.id;
    if (previous.socket === undefined) delete process.env.HC_TERMINAL_SOCKET; else process.env.HC_TERMINAL_SOCKET = previous.socket;
  });
  pi.events.on("herdr:bridge", (request: unknown) => {
    (request as { provide(api: unknown): void }).provide({
      version: 1,
      async origin() { return { terminal: "local/t1", pid: 1, session: owner }; },
      async command(name: string, args: Record<string, unknown>) {
        if (name === "workflow.get") return { version: 1, profiles: [{ id: "research", name: "Research", description: "Research", model: "fixture/fast", thinking: "low" }] };
        if (name === "agent.subagent") { alive = true; return { outcome: "started", terminal: "local/t7", model: "fixture/fast" }; }
        if (name === "agent.helper-locate") return null;
        if (name === "agent.list") return { agents: alive ? [{ terminal: "local/t7", name: "worker", state: "live", status: "working", pid: 7, session: "child" }] : [] };
        if (name === "agent.inspect" && alive && args.terminal === "local/t7") return { terminal: "local/t7", name: "worker", state: "live", status: "working", pid: 7, session: "child", inspection: { busy: true, failed: false, omitted: { calls: 0, reasoning: 0 }, events: [] } };
        if (name === "agent.ownership" && alive) { verified = true; return { owner: { terminal: "local/t1", session: owner }, revision: 0 }; }
        throw new Error(`Fixture cannot perform ${name}`);
      },
    });
  });
  pi.registerTool({
    name: "herdr_vanish_fixture", label: "Vanish fixture", description: "Remove a fixture helper and observe pending work.",
    parameters: Type.Object({}),
    async execute() {
      const until = async (check: () => boolean) => {
        const deadline = Date.now() + 10_000;
        while (!check()) { if (Date.now() > deadline) throw new Error("Fixture timed out"); await new Promise((resolve) => setTimeout(resolve, 20)); }
      };
      const pending = () => {
        const items: { kind: string; summary: string }[] = [];
        pi.events.emit("agent:pending-work", { version: 1, add: (item: { kind: string; summary: string }) => items.push(item) });
        return items.filter((item) => item.kind === "subagent" && item.summary.includes("local/t7"));
      };
      await until(() => verified && pending().length === 1);
      alive = false;
      // The listener's next event forces reconciliation instead of waiting for a reminder.
      for (const socket of sockets) socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: 2, type: "removed", terminal: "t7" } })}\n`);
      await until(() => pending().length === 0);
      return { content: [{ type: "text", text: "Fixture helper removed." }], details: { pending: pending() } };
    },
  });
  await herdr(pi);
}
