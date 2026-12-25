import { describe, expect, it } from "vitest";
import { HerdrService } from "#herdr/service.ts";
import { trackedBridge } from "./fixtures/exited-helper.ts";

/** A bridge that tracks requests like the App's, with one agent whose agent.send reply the test chooses. */
function harness(send: () => unknown) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const bridge = {
    ...trackedBridge(async (name, args) => {
      calls.push({ name, args });
      if (name === "agent.inspect")
        return {
          terminal: args.terminal,
          state: "live",
          pid: 1,
          session: "s1",
          inspection: { busy: false, events: [], omitted: { calls: 0, reasoning: 0 } },
        };
      if (name === "agent.list") return { agents: [{ terminal: "t1" }, { terminal: "t7" }] };
      if (name === "machine.list") return { local: { name: "workstation" }, machines: [] };
      if (name === "agent.send") return send();
      throw new Error(`unexpected ${name}`);
    }),
    origin: async () => ({ terminal: "t1" }),
  };
  const events = {
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide(bridge);
    },
  };
  return {
    service: new HerdrService({ events } as never, () => "owner", {}),
    bridge,
    attempts: () => calls.filter((call) => call.name === "agent.send").length,
  };
}
const fail = (message: string) => () => {
  throw new Error(message);
};

/** What the App answers before it starts the delivery, with the code each refusal reads as. */
const refusals: [message: string, code: string][] = [
  ...[
    "The agent PID or session changed. Inspect it and use the current identity.",
    "No current Pi identity in this terminal. Inspect it before acting.",
    "The agent is no longer asleep; inspect it again",
    "The headless helper changed; no message was sent. Inspect it again.",
  ].map((message): [string, string] => [message, "HERDR_STALE_TARGET"]),
  ["Do not manage the calling Pi through its own Herdr agent tool.", "HERDR_SEND_SELF"],
  [
    "The selector resolved through a display name. Use the stable terminal id from agent.list.",
    "HERDR_UNKNOWN_AGENT",
  ],
  ["Cannot inspect m/t7: terminal not found", "HERDR_UNKNOWN_AGENT"],
  ...[
    "Cannot inspect m/t7: connection closed",
    "The caller placement or core connection changed. Inspect Herdr before retrying.",
    "The App could not validate the request's caller or command. Inspect the initiating terminal before retrying.",
    "This machine's layout is unavailable. Try again when it reconnects.",
    "The agent was interrupted during startup. Inspect its recovered session before resuming or closing it.",
    "The agent was interrupted during startup. Inspect its recovered session before sending.",
    "The agent is still starting. Give its first message through create, not send.",
    "The Pi integration is unavailable; reload this Pi",
    "The Pi identity is unavailable",
    "The Pi follow-up message is too large",
    "The headless message is too large; no message was sent.",
    "The headless broker identity is unavailable; no message was sent.",
    "The Pi identity is unavailable; no message was sent.",
    "The Pi runtime is unavailable; no message was sent.",
    "Cannot verify the headless helper; no message was sent.",
    "The headless broker could not be reached before the deadline; no message was sent.",
    "The send deadline expired; no message was sent",
    "The GUI v2 connection changed. Inspect the agent before sending again.",
    // The App appends this advice to what it answers on the GUI v2 route.
    "This Pi does not support GUI v2 message delivery. Reload it with the updated Herdr integration, or switch it to TUI. Inspect the agent before resending.",
    "The headless broker message route is not available; the message was not sent. Inspect the agent before resending.",
  ].map((message): [string, string] => [message, "HERDR_SEND_REFUSED"]),
  // The App appends its own warning to any error of an outdated extension.
  [
    "The agent PID or session changed. Inspect it and use the current identity. The orchestration extension is outdated. Run reload_pi.",
    "HERDR_STALE_TARGET",
  ],
];

/** Answers that follow the start of the delivery, or that nothing places. */
const uncertain = [
  // The broker is also asked about a message it already queued, and may refuse the question.
  "The headless broker refused the message: This route does not accept headless messages.. No message was sent.",
  "The headless broker reported a delivery failure; inspect the agent before resending.",
  "Pi did not confirm GUI v2 message submission. Inspect the agent before resending.",
  "connection closed Inspect the agent before resending.",
  "agent.send: timed out",
  "App accepted the request, but completion is unknown. Inspect Herdr before repeating a mutation.",
  "The App restarted or its route changed; this request effect is unknown. Inspect it before retrying.",
  // Only a whole answer proves anything, not text that begins like one.
  "The Pi integration is unavailable; reload this Pi before it can confirm the message.",
  "Cannot inspect m/t9: terminal not found",
];

describe("a message the App did not deliver", () => {
  it.each(refusals)('reports the refusal "%s" as %s', async (message, code) => {
    const h = harness(fail(message));
    await h.service.read("herdr:m/t7", 3000);
    await expect(h.service.send("herdr:m/t7", "hello")).rejects.toMatchObject({
      code,
      effect: "not-applied",
    });
    expect(h.attempts()).toBe(1);
    // Nothing happened, so the App has no interrupted message left to report.
    expect(h.bridge.unsettled()).toEqual([]);
  });

  it.each(uncertain)('keeps the delivery of "%s" unknown', async (message) => {
    const h = harness(fail(message));
    await h.service.read("herdr:m/t7", 3000);
    await expect(h.service.send("herdr:m/t7", "hello")).rejects.toMatchObject({
      code: "HERDR_OUTCOME_UNKNOWN",
      effect: "unknown",
    });
    expect(h.bridge.unsettled()).toEqual(["agent.send"]);
  });

  it("still reports the refusal when the App's record cannot be settled", async () => {
    const h = harness(fail("The send deadline expired; no message was sent"));
    h.bridge.recovery.list = async () => {
      throw new Error("fixture");
    };
    await h.service.read("herdr:m/t7", 3000);
    await expect(h.service.send("herdr:m/t7", "hello")).rejects.toMatchObject({
      code: "HERDR_SEND_REFUSED",
      effect: "not-applied",
    });
  });

  it("delivers an accepted message once", async () => {
    const h = harness(() => ({ outcome: "submitted" }));
    await h.service.read("herdr:m/t7", 3000);
    await h.service.send("herdr:m/t7", "hello");
    expect(h.attempts()).toBe(1);
    expect(h.bridge.unsettled()).toEqual([]);
  });

  it.each([
    [
      "The agent PID or session changed. Inspect it and use the current identity.",
      "refused",
      [] as string[],
    ],
    ["agent.send: timed out", "unknown", ["agent.send"]],
  ])('reports a broadcast recipient answered "%s" as %s', async (message, outcome, unsettled) => {
    const h = harness(fail(message));
    expect(await h.service.broadcast("herdr:", "hello")).toMatchObject([
      { terminal: "t7", outcome },
    ]);
    expect(h.bridge.unsettled()).toEqual(unsettled);
  });
});
