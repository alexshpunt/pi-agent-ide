/// <reference types="node" />
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { usageFetch } from "#axi/usage-fetch.ts";

void test("identity is resolved before dispatch and cached for this runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "linear-usage-identity-"));
  let release!: (identity: string) => void;
  const identity = new Promise<string>((resolve) => {
    release = resolve;
  });
  let lookups = 0;
  let dispatched = 0;
  const observed = usageFetch({
    env: { PI_CODING_AGENT_DIR: root },
    mcpUrl: "https://example.test/mcp",
    identity: () => {
      lookups++;
      return identity;
    },
    fetchImpl: async () => {
      dispatched++;
      return new Response("ok");
    },
  });
  const init = {
    method: "POST",
    body: JSON.stringify({ method: "tools/call", params: { name: "update_issue" } }),
  };
  try {
    const first = observed("https://example.test/mcp", init);
    assert.equal(dispatched, 0);
    release("viewer");
    await first;
    await observed("https://example.test/mcp", init);
    assert.equal(dispatched, 2);
    assert.equal(lookups, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
