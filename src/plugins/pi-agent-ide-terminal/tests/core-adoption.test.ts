import { expect, test } from "vitest";
import {
  attachAdopted,
  listAdoptionCandidates,
  readFinished,
} from "#src/plugins/pi-agent-ide-terminal/src/core-adoption.ts";
import { CoreRpcError } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";
import type { CoreConnection } from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";

const label = {
  version: 1,
  session: "aabbccddeeff",
  agent: "agent-one",
  tool: "bash",
  background: true,
  started: "2026-01-01T00:00:00.000Z",
  command: "echo marker",
  name: null,
};
const record = {
  address: "t2",
  parent: "t1",
  state: "live",
  labels: { "pi.shell": JSON.stringify(label) },
  cwd: "/tmp",
  cols: 80,
  rows: 24,
};
function connection(call: CoreConnection["call"]): CoreConnection {
  return {
    call,
    close() {},
    send() {},
    onStream() {
      return () => {};
    },
    onDisconnect() {
      return () => {};
    },
  };
}

test("adopts only correctly labelled children of this parent and Pi session", async () => {
  const client = connection(async () => ({
    terminals: [
      record,
      { ...record, address: "other-parent", parent: "t3" },
      {
        ...record,
        address: "other-agent",
        labels: { "pi.shell": JSON.stringify({ ...label, agent: "agent-two" }) },
      },
      { ...record, address: "unlabelled", labels: {} },
      { ...record, address: "bad-label", labels: { "pi.shell": "{" } },
      {
        ...record,
        address: "bad-id",
        labels: { "pi.shell": JSON.stringify({ ...label, session: "not-an-id" }) },
      },
      { ...record, address: "finished", state: "finished" },
      { address: "malformed" },
    ],
  }));
  const found = await listAdoptionCandidates(client, "t1", "agent-one");
  expect(found.map((candidate) => candidate.record.address)).toEqual(["t2", "finished"]);
});

test("recovers a terminal which finished between list and attach", async () => {
  const calls: string[] = [];
  const client = connection(async (method) => {
    calls.push(method);
    if (method === "terminal.attach") throw new CoreRpcError("finished", "finished");
    if (method === "terminal.get")
      return { ...record, state: "finished", exit_code: 3, finished_ms: 100 };
    if (method === "terminal.read") return { text: "marker" };
    throw new Error("Unexpected request");
  });
  expect(await attachAdopted(client, record, "t1")).toBeUndefined();
  const result = await readFinished(client, record.address, "t1");
  expect(result.record.exit_code).toBe(3);
  expect(result.text).toBe("marker");
  expect(calls).toEqual(["terminal.attach", "terminal.get", "terminal.read"]);
});
