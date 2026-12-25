import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import herdr from "../../src/index.ts";
import type { OwnershipReceiver, OwnershipReport } from "../../src/ownership-events.ts";

/** A real ownership transfer and watch, with a controllable helper timeline. */
export default async function checkpointFixture(pi: ExtensionAPI) {
  let session = "";
  let reply = "shard-17-result";
  let inspections = 0;
  let ordinaryInspections = 0;
  let reports: OwnershipReport[] = [];
  let replica: { reply: string; at: string } | undefined;
  const savedReport = JSON.parse(process.env.HERDR_CHECKPOINT_REPORT ?? "null") as OwnershipReport | null;
  const ordinary = { terminal: "t10", session: savedReport?.target.session ?? "replica-session", pid: 20, root: "t10" };
  const target = { terminal: "t9", session: "helper-session", pid: 19, root: "t9" };
  const recipient = () => ({ terminal: "t1", session });
  const gain = () => ({
    version: 1, kind: "gain", id: "gain-receipt", requestId: "transfer-12",
    recipient: recipient(), target: { ...target, name: "CI coordinator", status: "done" },
    oldOwner: { terminal: "t0", session: "old-owner" }, newOwner: recipient(), revision: 12,
  });
  const receive = (event: unknown) => {
    let receiver: OwnershipReceiver | undefined;
    pi.events.emit("herdr:ownership-event", { provide: (api: OwnershipReceiver) => (receiver = api) });
    if (!receiver) throw new Error("Ownership receiver unavailable");
    return receiver.receive(event);
  };
  const waitFor = async (condition: () => boolean, what: string) => {
    const deadline = Date.now() + 8_000;
    while (!condition() && Date.now() < deadline) await sleep(25);
    if (!condition()) throw new Error(`Timed out waiting for ${what}`);
  };
  pi.on("session_start", (_event, ctx) => {
    session = ctx.sessionManager.getSessionId();
    reply = "shard-17-result";
    inspections = 0;
    ordinaryInspections = 0;
    reports = [];
    replica = { reply: "ordinary-result", at: "2099-12-06T09:00:01Z" };
  });
  pi.events.on("herdr:bridge", (event: unknown) => {
    (event as { provide(api: unknown): void }).provide({
      version: 1,
      async command(name: string, args: Record<string, unknown>) {
        if (name === "agent.replicate") {
          const header = JSON.parse((await readFile(String(args.session), "utf8")).split("\n", 1)[0]) as { id: string };
          ordinary.session = header.id;
          replica = { reply: "inherited", at: "2026-11-19T00:00:00Z" };
          return { terminal: ordinary.terminal, tab: "tb10", space: "sp1" };
        }
        if (name === "agent.list") return { agents: [
          { ...gain().target, state: "live" },
          { ...ordinary, name: "ordinary", status: "done", state: "live" },
        ] };
        if (name === "agent.helper-locate") return args.terminal === ordinary.terminal ? null : { ...target, revision: 12 };
        if (name === "agent.ownership") return { owner: recipient(), revision: args.terminal === ordinary.terminal ? 0 : 12 };
        if (name === "agent.inspect") {
          if (args.terminal === ordinary.terminal) {
            ordinaryInspections++;
            return { ...ordinary, name: "ordinary", state: "live", inspection: {
            busy: false, pending: [{ kind: "shell", summary: "shell:fixture", state: "running", wakes: true, wakeOn: "completion", startedAt: 1796900000000 }],
            omitted: { calls: 0, reasoning: 0 }, events: [{ kind: "reply", at: replica?.at, text: replica?.reply }],
          } };
          }
          inspections++;
          return { ...target, state: "live", inspection: {
            busy: false, pending: [{ kind: "shell", summary: "shell:transfer", state: "running", wakes: true, wakeOn: "completion", startedAt: 1796900000000 }], omitted: { calls: 0, reasoning: 0 },
            events: [{ kind: "reply", at: "2026-12-06T09:00:00Z", text: reply }],
          } };
        }
        throw new Error(`Unexpected fixture command: ${name}`);
      },
      async ownershipReport(args: OwnershipReport) {
        reports.push(args);
        return receive({ version: 1, kind: "report", recipient: recipient(), ...args });
      },
    });
  });
  await herdr(pi);
  pi.registerTool({
    name: "checkpoint_fixture", label: "Checkpoint fixture", description: "Exercise checkpoint restoration",
    parameters: Type.Object({ phase: Type.Union([Type.Literal("seed"), Type.Literal("checkpoint"), Type.Literal("probe")]) }),
    async execute(_id, args, _signal, _update, ctx) {
      let details: Record<string, unknown>;
      if (args.phase === "seed") {
        const receipt = receive(gain());
        if (!replica) throw new Error("Ordinary replica was not launched");
        await waitFor(() => ordinaryInspections >= 2, "ordinary replica baseline");
        replica = { reply: "ordinary-result", at: "2099-12-06T09:00:01Z" };
        await waitFor(() => reports.some((report) => report.target.terminal === ordinary.terminal) &&
          reports.some((report) => report.target.terminal === target.terminal), "both helper stops");
        details = { receipt,
          ordinaryReported: reports.some((report) => report.target.terminal === ordinary.terminal),
          transferredReported: reports.some((report) => report.target.terminal === target.terminal),
          ordinaryReport: reports.find((report) => report.target.terminal === ordinary.terminal),
          transferredReport: reports.find((report) => report.target.terminal === target.terminal) };
      } else if (args.phase === "checkpoint") {
        pi.events.emit("pi-compact:prepare-checkpoints", { ctx, compactionId: "fixture-compaction", archivesOtherBranches: true });
        details = {};
      } else {
        await waitFor(() => inspections >= 2, "restored helper inspection");
        // Allow the original stop to pass through the same asynchronous watch path.
        await sleep(2_500);
        const baseline = receive({ version: 1, kind: "baseline", id: "baseline", recipient: recipient(), target, revision: 12 });
        const duplicate = receive(gain());
        const ordinaryReport = JSON.parse(process.env.HERDR_CHECKPOINT_REPORT ?? "null") as OwnershipReport;
        const duplicateStop = receive({ version: 1, kind: "report", recipient: recipient(), ...ordinaryReport });
        const transferredReport = JSON.parse(process.env.HERDR_CHECKPOINT_TRANSFERRED_REPORT ?? "null") as OwnershipReport;
        const duplicateTransferredStop = receive({ version: 1, kind: "report", recipient: recipient(), ...transferredReport });
        const repeatedReports = reports.length;
        reply = "shard-17-next-result";
        await waitFor(() => reports.length > repeatedReports, "new helper stop");
        details = { baseline, duplicate, duplicateStop, duplicateTransferredStop, repeatedReports, newReports: reports.length - repeatedReports,
          newReport: reports.at(-1)?.report.content };
      }
      return { content: [{ type: "text", text: "Fixture complete" }], details };
    },
  });
  pi.registerCommand("checkpoint-resume", {
    description: "Resume an isolated session copy",
    async handler(_args, ctx) {
      const sessionPath = process.env.HERDR_CHECKPOINT_SESSION;
      if (!sessionPath) throw new Error("Missing session copy");
      await ctx.switchSession(sessionPath, { async withSession(current) {
        await current.sendUserMessage("Probe the restored ownership event.");
      } });
    },
  });
}
