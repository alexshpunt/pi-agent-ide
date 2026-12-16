import assert from "node:assert/strict";
import { test } from "vitest";
import { publishGateStatus } from "./pre-push-status.ts";

const sha = "a".repeat(40);

test("waits for the pushed commit and records success on that SHA exactly once", async () => {
  const requests: { url: string; method: string; body: unknown }[] = [];
  let probes = 0;
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({
      url: input instanceof Request ? input.url : input.toString(),
      method: init?.method ?? "GET",
      body: init?.body,
    });
    if (!init?.method) return new Response(null, { status: ++probes === 1 ? 404 : 200 });
    return new Response(null, { status: 201 });
  };
  await publishGateStatus(sha, "fixture-token", { fetcher, wait: async () => {} });
  assert.deepEqual(
    requests.map((request) => request.method),
    ["GET", "GET", "POST"],
  );
  assert.ok(requests.every((request) => request.url.endsWith(sha)));
  const status = JSON.parse(String(requests[2]?.body)) as { state: string; context: string };
  assert.equal(status.state, "success");
  assert.equal(status.context, "pre-push-gate");
});

test("does not write a status when the commit does not appear or the probe fails", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls++;
    return new Response(null, { status: 404 });
  };
  await assert.rejects(
    publishGateStatus(sha, "fixture-token", { fetcher, wait: async () => {}, attempts: 2 }),
  );
  assert.equal(calls, 2);
  await assert.rejects(
    publishGateStatus(sha, "fixture-token", {
      fetcher: async () => new Response(null, { status: 403 }),
    }),
  );
});

test("does not retry a status write with an unknown outcome", async () => {
  let writes = 0;
  const fetcher: typeof fetch = async (_input, init) => {
    if (!init?.method) return new Response(null, { status: 200 });
    writes++;
    throw new Error("connection lost");
  };
  await assert.rejects(publishGateStatus(sha, "fixture-token", { fetcher }));
  assert.equal(writes, 1);
});
