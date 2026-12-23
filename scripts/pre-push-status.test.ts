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

const unknownCommit = () =>
  Response.json({ message: `No commit found for SHA: ${sha}` }, { status: 422 });

/** Answer commit lookups in order, repeating the last answer, and record what was requested. */
function lookups(...answers: (() => Response)[]) {
  const seen = { methods: [] as string[], waits: 0 };
  let probes = 0;
  const fetcher: typeof fetch = async (_input, init) => {
    seen.methods.push(init?.method ?? "GET");
    if (init?.method) return new Response(null, { status: 201 });
    const answer = answers[Math.min(probes++, answers.length - 1)];
    assert.ok(answer);
    return answer();
  };
  const wait = async () => {
    seen.waits++;
  };
  return { seen, options: { fetcher, wait } };
}

test("waits for a commit that GitHub reports as unknown with 422", async () => {
  const { seen, options } = lookups(unknownCommit, () => new Response(null, { status: 200 }));
  await publishGateStatus(sha, "fixture-token", options);
  assert.deepEqual(seen.methods, ["GET", "GET", "POST"]);
  assert.equal(seen.waits, 1);
});

test("shares one attempt limit between 404 and 422 answers", async () => {
  const missing = () => new Response(null, { status: 404 });
  const { seen, options } = lookups(missing, unknownCommit, missing, unknownCommit);
  await assert.rejects(publishGateStatus(sha, "fixture-token", { ...options, attempts: 4 }));
  assert.deepEqual(seen.methods, ["GET", "GET", "GET", "GET"]);
  assert.equal(seen.waits, 3);
});

test("fails at once on another 422 and shows GitHub's message", async () => {
  const message = "fixture validation failure";
  const { seen, options } = lookups(() => Response.json({ message }, { status: 422 }));
  await assert.rejects(publishGateStatus(sha, "fixture-token", options), (error: Error) =>
    error.message.includes(message),
  );
  assert.deepEqual(seen.methods, ["GET"]);
  assert.equal(seen.waits, 0);
});

test.each([
  ["no body", null],
  ["a body that is not JSON", "<html>No commit found for SHA</html>"],
  ["JSON null", "null"],
  ["JSON without a message", "{}"],
  ["a message that is not text", '{"message":{}}'],
])("fails at once on a 422 with %s", async (_name, body) => {
  const { seen, options } = lookups(() => new Response(body, { status: 422 }));
  await assert.rejects(publishGateStatus(sha, "fixture-token", options), /422/);
  assert.deepEqual(seen.methods, ["GET"]);
  assert.equal(seen.waits, 0);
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
