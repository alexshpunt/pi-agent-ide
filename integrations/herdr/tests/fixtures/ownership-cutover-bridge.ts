import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import herdr from "../../src/index.ts";
import type { OwnershipReceiver, OwnershipReport } from "../../src/ownership-events.ts";

export default async function fixture(pi: ExtensionAPI) {
  let session = "";
  let reported: OwnershipReport | undefined;
  let calls = 0;
  let cancelling = false;
  let cancelReceipts: Record<string, unknown> | undefined;
  let dequeueProbe: "pending" | "sent" | undefined;
  let panelOpen = false;
  let wakeOnSettle = false;
  let wakeDispatch: Record<string, unknown> | undefined;
  const wakeReport = () => ({
    version: 1,
    kind: "report",
    id: "idle-panel-report",
    recipient: recipient(),
    target,
    revision: 12,
    report: { customType: "herdr-replica", content: "idle-panel-result", details: {}, wake: true },
  });
  const target = { terminal: "t9", session: "helper-session", pid: 19, root: "t9" };
  const recipient = () => ({ terminal: "t1", session });
  const gain = () => ({
    version: 1,
    kind: "gain",
    id: "gain-receipt",
    requestId: "transfer-12",
    recipient: recipient(),
    target: { ...target, name: "CI coordinator", status: "done", task: "Reconcile shard-17" },
    oldOwner: { terminal: "t0", session: "old-owner" },
    newOwner: recipient(),
    revision: 12,
  });
  const receive = (event: unknown) => {
    let receiver: OwnershipReceiver | undefined;
    pi.events.emit("herdr:ownership-event", { provide: (api: OwnershipReceiver) => (receiver = api) });
    if (!receiver) throw new Error("Ownership receiver is unavailable");
    return receiver.receive(event);
  };
  pi.on("session_start", (_event, ctx) => {
    session = ctx.sessionManager.getSessionId();
    reported = undefined;
    calls = 0;
    cancelling = false;
    cancelReceipts = undefined;
    dequeueProbe = undefined;
    panelOpen = false;
    wakeOnSettle = false;
    wakeDispatch = undefined;
  });
  pi.events.on("herdr:bridge", (event: unknown) => {
    (event as { provide(api: unknown): void }).provide({
      version: 1,
      async command(name: string) {
        calls++;
        if (name === "agent.list")
          return { agents: cancelReceipts || dequeueProbe ? [] : [{ ...gain().target, state: "live" }] };
        if (name === "agent.helper-locate") return { ...target, revision: 12 };
        if (name === "agent.ownership") return { owner: recipient(), revision: 12 };
        if (name === "agent.inspect")
          return {
            ...target,
            state: "live",
            inspection: {
              busy: false,
              pending: [],
              omitted: { calls: 0, reasoning: 0 },
              events: [{ kind: "reply", at: "2026-12-06T09:00:00Z", text: "shard-17-result" }],
            },
          };
        throw new Error(`Unexpected fixture command: ${name}`);
      },
      async ownershipReport(args: OwnershipReport) {
        reported = args;
        return receive({ version: 1, kind: "report", recipient: recipient(), ...args });
      },
    });
  });
  pi.registerTool({
    name: "ownership_fixture",
    label: "Ownership fixture",
    description: "Deliver fixture ownership events",
    parameters: Type.Object({
      phase: Type.Union([
        Type.Literal("deliver"),
        Type.Literal("cancel"),
        Type.Literal("dequeue"),
        Type.Literal("retry"),
        Type.Literal("independent"),
        Type.Literal("recheck"),
        Type.Literal("open-panel"),
        Type.Literal("panel-probe"),
      ]),
    }),
    async execute(_id, args, _signal, _update, ctx) {
      let details: Record<string, unknown>;
      if (args.phase === "deliver") {
        const wrongSession = receive({
          ...gain(),
          recipient: { terminal: "t1", session: "former-session" },
        });
        pi.events.emit("herdr:blocked", { active: true });
        const blocked = receive(gain());
        pi.events.emit("herdr:blocked", { active: false });
        const queued = receive(gain());
        const repeat = receive(gain());
        const callsUnderFence = calls;
        const quiet = receive({
          ...gain(),
          kind: "moved",
          id: "quiet-receipt",
          recipient: recipient(),
          target: { ...gain().target, terminal: "t1", session, name: "New operator" },
          newOwner: { terminal: "t2", session: "new-owner" },
        });
        const deadline = Date.now() + 8_000;
        while (!reported && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 25));
        details = { wrongSession, blocked, queued, repeat, quiet, callsUnderFence, report: reported };
      } else if (args.phase === "open-panel") {
        ctx.ui.setWidget("ownership-test-panel", () => {
          panelOpen = true;
          return Object.assign(new Text("Pending question", 0, 0), {
            dispose() { panelOpen = false; },
          });
        });
        pi.events.emit("herdr:blocked", { active: true });
        wakeOnSettle = true;
        details = { panelOpen };
      } else if (args.phase === "panel-probe") {
        details = { panelOpen, dispatch: wakeDispatch, replay: receive(wakeReport()) };
        ctx.ui.setWidget("ownership-test-panel", undefined);
        pi.events.emit("herdr:blocked", { active: false });
      } else if (args.phase === "independent") {
        const loss = {
          ...gain(),
          kind: "loss",
          id: "independent-loss",
          revision: 13,
          oldOwner: recipient(),
          newOwner: null,
        };
        details = {
          loss: receive(loss),
          repeated: receive(loss),
          moved: receive({
            ...loss,
            kind: "moved",
            id: "independent-moved",
            target: { ...gain().target, terminal: "t1", root: "t1", session, name: "New operator" },
          }),
          gain: receive({ ...loss, kind: "gain", id: "invalid-independent-gain" }),
        };
      } else if (args.phase === "cancel") {
        cancelling = true;
        cancelReceipts = { first: receive(gain()), repeat: receive(gain()) };
        // The real interactive context uses the same queue clear as Escape.
        ctx.abort();
        details = cancelReceipts;
      } else if (args.phase === "dequeue") {
        pi.sendUserMessage("Queued editor draft.", { deliverAs: "steer" });
        const deadline = Date.now() + 2_000;
        while (!ctx.hasPendingMessages() && Date.now() < deadline) await sleep(10);
        if (!ctx.hasPendingMessages()) throw new Error("Editor draft did not enter Pi's queue");
        dequeueProbe = "pending";
        const first = receive(gain());
        const repeat = receive(gain());
        // Send Pi's default dequeue key through the real interactive input handler.
        const windowsKeys =
          process.platform === "win32" ||
          (process.platform === "linux" && Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP));
        process.stdin.emit("data", windowsKeys ? "\x1b[113;3u" : "\x1bp");
        details = {
          first,
          repeat,
          editor: ctx.ui.getEditorText(),
          hasPendingMessages: ctx.hasPendingMessages(),
        };
        // The shared runner types its shutdown command into an empty editor.
        ctx.ui.setEditorText("");
      } else if (args.phase === "retry") {
        details = { first: receive(gain()), repeat: receive(gain()) };
      } else {
        details = {
          cancel: cancelReceipts,
          gain: receive(gain()),
          report: reported && receive({ version: 1, kind: "report", recipient: recipient(), ...reported }),
          baseline: receive({
            version: 1, kind: "baseline", id: "baseline", recipient: recipient(), target, revision: 12,
          }),
        };
      }
      return { content: [{ type: "text", text: "fixture delivered" }], details };
    },
  });
  await herdr(pi);
  pi.on("agent_settled", (event, ctx) => {
    if (wakeOnSettle) {
      wakeOnSettle = false;
      setImmediate(() => {
        const idle = ctx.isIdle();
        const panel = panelOpen;
        const first = receive(wakeReport());
        const repeat = receive(wakeReport());
        wakeDispatch = { idle, panelOpen: panel, first, repeat };
      });
    }
    if (dequeueProbe === "pending") {
      dequeueProbe = "sent";
      // Start a probe independently of the gain so a lost wake fails on its receipt, not a timeout.
      pi.sendUserMessage("Probe ownership redelivery.");
    }
    if (!cancelling || !event.aborted || !cancelReceipts) return;
    cancelling = false;
    cancelReceipts.retried = receive(gain());
    cancelReceipts.replayed = receive(gain());
  });
}
