import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import herdr from "../../src/index.ts";
import type { OwnershipReceiver } from "../../src/ownership-events.ts";

export default async function checkpointGrowthFixture(pi: ExtensionAPI) {
  await herdr(pi);
  pi.registerTool({
    name: "checkpoint_growth_fixture",
    label: "Checkpoint growth fixture",
    description: "Deliver and verify ownership reports",
    parameters: Type.Object({ phase: Type.Union([Type.Literal("deliver"), Type.Literal("checkpoint"), Type.Literal("audit")]) }),
    async execute(_id, args, _signal, _update, ctx) {
      let receiver: OwnershipReceiver | undefined;
      pi.events.emit("herdr:ownership-event", { provide: (api: OwnershipReceiver) => (receiver = api) });
      if (!receiver) throw new Error("Ownership receiver unavailable");
      const round = Number(process.env.HERDR_GROWTH_ROUND);
      const recipient = { terminal: "owner", session: ctx.sessionManager.getSessionId() };
      const event = (index: number) => ({
        version: 1, kind: "report", id: `delivery-${index}`, recipient,
        target: { terminal: "helper", session: "helper-session", root: "helper", pid: 19 },
        revision: 1,
        report: { customType: "herdr-replica", content: `result-${index}-${"x".repeat(1024)}`, details: {}, wake: false },
      });
      let details: unknown = {};
      if (args.phase === "deliver") {
        details = Array.from({ length: 40 }, (_, index) => receiver!.receive(event(round * 40 + index)).state);
      } else if (args.phase === "checkpoint") {
        pi.events.emit("pi-compact:prepare-checkpoints", { ctx, compactionId: `round-${round}`, archivesOtherBranches: true });
      } else {
        details = Array.from({ length: round * 40 }, (_, index) => receiver!.receive(event(index)).state);
      }
      return { content: [{ type: "text", text: "Fixture complete" }], details };
    },
  });
  pi.registerCommand("growth-resume", {
    description: "Resume an isolated session copy",
    async handler(_args, ctx) {
      const sessionPath = process.env.HERDR_GROWTH_SESSION;
      if (!sessionPath) throw new Error("Missing session copy");
      await ctx.switchSession(sessionPath, { async withSession(current) {
        await current.sendUserMessage("Continue the compaction scenario.");
      } });
    },
  });
}
