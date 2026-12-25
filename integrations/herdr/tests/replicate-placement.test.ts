import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerReplicate } from "#herdr/replicate.ts";
import { HerdrService } from "#herdr/service.ts";
import { AgentWaiter } from "#herdr/wait.ts";

type Tool = {
  name: string;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal: undefined,
    update: undefined,
    ctx: unknown,
  ): Promise<{ content: { text: string }[]; details: Record<string, unknown> }>;
};

describe("replica placement", () => {
  it.each([true, false])(
    "reports the receipt placement when present: %s",
    async (hasPlacement: boolean) => {
      const directory = await mkdtemp(path.join(tmpdir(), "herdr-replica-placement-"));
      const placement = hasPlacement
        ? { space: "laptop/sp-fixture", tab: "laptop/tb-fixture" }
        : {};
      const events = {
        on() {
          return () => {};
        },
        emit(_name: string, request: { provide(api: unknown): void }) {
          request.provide({
            version: 1,
            async command(name: string) {
              if (name === "agent.replicate")
                return { outcome: "started", terminal: "laptop/t9", ...placement };
              if (name === "agent.list") return { agents: [] };
              if (name === "agent.helper-locate") return null;
              throw new Error(`unexpected ${name}`);
            },
          });
        },
      };
      const registered = new Map<string, Tool>();
      const pi = {
        events,
        on() {},
        registerMessageRenderer() {},
        registerTool(tool: Tool) {
          registered.set(tool.name, tool);
        },
        getThinkingLevel: () => "low",
        sendMessage() {},
        appendEntry() {},
      };
      const service = new HerdrService({ events }, () => "owner");
      const waiter = new AgentWaiter(service, async () => 3000, {
        pollMs: 1,
        sendGraceMs: 5000,
        maxFailures: 50,
      });
      const watcher = registerReplicate(pi as never, waiter, () => "owner");
      try {
        const replicate = registered.get("replicate");
        if (!replicate) throw new Error("replicate was not registered");
        const result = await replicate.execute(
          "call-1",
          { name: "worker", task: "Do the task" },
          undefined,
          undefined,
          {
            cwd: directory,
            model: { provider: "fixture", id: "model" },
            sessionManager: {
              getSessionFile: () => path.join(directory, "parent.jsonl"),
              getSessionDir: () => directory,
              getBranch: () => [],
              buildSessionProjection: () => ({ messages: [] }),
            },
          },
        );
        expect(result.content[0].text).toContain("herdr:laptop/t9");
        expect(result.details.space).toBe(placement.space);
        expect(result.details.tab).toBe(placement.tab);
        for (const value of Object.values(placement))
          expect(result.content[0].text).toContain(value);
      } finally {
        watcher.stopAll();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
