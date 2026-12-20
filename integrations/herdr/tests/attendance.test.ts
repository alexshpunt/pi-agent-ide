import { describe, expect, it, vi } from "vitest";
import {
  isOwnerTaggedInput,
  registerAttendance,
  startsAttendance,
  workingDocumentAddress,
} from "#herdr/attendance.ts";
import type { Inspection } from "#herdr/timeline.ts";

function harness(
  options: {
    owner?: string | undefined;
    sendFails?: boolean;
    inspection?: Partial<Inspection["inspection"]>;
  } = {},
) {
  const sent: string[] = [];
  const labels: Record<string, string>[] = [];
  const entries: { customType?: string; data?: unknown }[] = [];
  const handlers = new Map<string, ((...args: never[]) => unknown)[]>();
  const pi = {
    on(name: string, handler: (...args: never[]) => unknown) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      return () => undefined;
    },
    appendEntry(customType: string, data?: unknown) {
      entries.push({ customType, data });
    },
    events: {
      emit() {},
      on() {
        return () => undefined;
      },
    },
  } as never;
  const value: Inspection = {
    terminal: "workstation/t2",
    name: "helper-fixture",
    state: "live",
    pid: 8,
    session: "helper-session",
    inspection: {
      busy: false,
      failed: false,
      omitted: { calls: 0, reasoning: 0 },
      events: [{ kind: "reply", at: "2026-12-03T00:00:00Z", text: "kind: reply" }],
      ...options.inspection,
    },
  };
  const service = {
    terminalId: "t2",
    coreEndpoint: undefined,
    ownerAddress: vi.fn(async () => options.owner),
    selfAddress: vi.fn(async () => "workstation/t2"),
    selfName: vi.fn(async () => "helper-fixture"),
    inspect: vi.fn(async () => value),
    send: vi.fn(async (_to: string, text: string) => {
      if (options.sendFails) throw new Error("send failed");
      sent.push(text);
    }),
    setCoreLabels: vi.fn(async (_terminal: string, next: Record<string, string>) => {
      labels.push(next);
      return true;
    }),
  };
  const controller = registerAttendance(pi, service as never, vi.fn());
  const fire = async (name: string, ...args: unknown[]) => {
    for (const handler of handlers.get(name) ?? []) await handler(...(args as never[]));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { controller, service, pi, entries, labels, sent, fire, value };
}

describe("helper attendance", () => {
  it("treats interactive and untagged RPC input as user chat, not self-wake or owner tags", () => {
    expect(startsAttendance({ source: "interactive", text: "hello" })).toBe(true);
    expect(startsAttendance({ source: "rpc", text: "hello" })).toBe(true);
    expect(startsAttendance({ source: "rpc", text: '<hc from="workstation/t1">task</hc>' })).toBe(
      false,
    );
    expect(startsAttendance({ source: "extension", text: "wake" })).toBe(false);
    expect(isOwnerTaggedInput('<hc from="workstation/t1">task</hc>')).toBe(true);
    expect(isOwnerTaggedInput('user mentions <hc from="x"> later')).toBe(false);
  });

  it("recognizes write targets for the working document", () => {
    expect(workingDocumentAddress("herdr:workstation/t2/working-document")).toBe("workstation/t2");
    expect(workingDocumentAddress("herdr:t2/working-document")).toBe("t2");
    expect(workingDocumentAddress("herdr:t2")).toBeUndefined();
  });

  it("does not start attendance for an agent without an owner", async () => {
    const h = harness();
    await h.fire("input", { type: "input", source: "rpc", text: "hello" });
    expect(h.controller.attended()).toBe(false);
    expect(h.labels).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it("starts one stretch for user input and ends it on an owner write", async () => {
    const h = harness({ owner: "herdr:workstation/t1" });
    await h.fire("input", { type: "input", source: "rpc", text: "hello" });
    expect(h.controller.attended()).toBe(true);
    const start = h.labels.find((label) => label["herdr.attendance-id"]);
    expect(start?.["herdr.attendance-id"]).toMatch(/^[0-9a-f-]+$/u);
    expect(start?.["herdr.attendance-request"]).toBe("");
    await h.fire("input", { type: "input", source: "rpc", text: "another user message" });
    expect(h.labels.filter((label) => label["herdr.attendance-id"])).toHaveLength(1);
    await h.fire("input", {
      type: "input",
      source: "extension",
      text: '<hc from="workstation/t1 owner">owner write</hc>',
    });
    expect(h.controller.attended()).toBe(false);
    expect(h.labels.at(-1)).toMatchObject({
      "herdr.attendance-id": "",
      "herdr.attendance-request": "",
    });
  });

  it("marks done once, clears both labels, and includes the timeline and working document", async () => {
    const h = harness({
      owner: "herdr:workstation/t1",
      inspection: { workingDocument: "/work/draft.md" },
    });
    await h.fire("input", { type: "input", source: "rpc", text: "hello" });
    const token = h.labels.find((label) => label["herdr.attendance-id"])?.["herdr.attendance-id"];
    expect(token).toBeTruthy();
    if (!token) throw new Error("missing attendance token");
    await h.controller.setWorkingDocument("/work/current.md");
    await h.controller.request(token);
    await h.controller.request(token);
    expect(h.controller.attended()).toBe(false);
    expect(h.service.send).toHaveBeenCalledTimes(1);
    expect(h.sent[0]).toContain("User marked helper-fixture as done.");
    expect(h.sent[0]).toContain("working document: /work/current.md");
    expect(h.sent[0]).toContain("status:");
    expect(h.labels.at(-1)).toMatchObject({
      "herdr.attendance-id": "",
      "herdr.attendance-request": "",
    });
    expect(h.labels.some((label) => label["herdr.working-document"] === "/work/current.md")).toBe(
      true,
    );
  });

  it("keeps a failed handoff as a pending session entry for retry", async () => {
    const h = harness({ owner: "herdr:workstation/t1", sendFails: true });
    await h.fire("input", { type: "input", source: "rpc", text: "hello" });
    const token = h.labels.find((label) => label["herdr.attendance-id"])?.["herdr.attendance-id"];
    expect(token).toBeTruthy();
    if (!token) throw new Error("missing attendance token");
    await h.controller.request(token);
    expect(h.controller.attended()).toBe(false);
    const pending = h.entries.find((entry) => entry.customType === "herdr-attendance-handoff");
    expect(pending?.data).toMatchObject({
      to: "herdr:workstation/t1",
      status: "pending",
    });
  });

  it("restores a persisted attended stretch and clears labels on shutdown", async () => {
    const h = harness({ owner: "herdr:workstation/t1" });
    const context = {
      sessionManager: {
        getBranch: () => [
          {
            type: "custom",
            customType: "herdr-attendance",
            data: { withUser: true, token: "saved-token", owner: "herdr:workstation/t1" },
          },
        ],
      },
    };
    await h.fire("session_start", {}, context);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.controller.attended()).toBe(true);
    expect(h.labels.at(-1)).toMatchObject({
      "herdr.attendance-id": "saved-token",
      "herdr.attendance-request": "",
    });
    await h.fire("session_shutdown");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.labels.at(-1)).toMatchObject({
      "herdr.attendance-id": "",
      "herdr.attendance-request": "",
    });
  });
});
