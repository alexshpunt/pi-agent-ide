/// <reference types="node" />
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { usageFetch } from "#axi/usage-fetch.ts";

void test("an unresponsive quota probe cannot delay the MCP response", async () => {
  const root = await mkdtemp(join(tmpdir(), "linear-usage-probe-"));
  let release!: () => void;
  const probe = new Promise<void>((resolve) => {
    release = resolve;
  });
  const options = {
    env: { PI_CODING_AGENT_DIR: root },
    mcpUrl: "https://example.test/mcp",
    identity: async () => "viewer",
    probe: async () => probe,
    fetchImpl: async () => new Response("ok"),
  };
  const observed = usageFetch(options);
  try {
    const response = observed("https://example.test/mcp", {
      method: "POST",
      body: JSON.stringify({ method: "tools/call", params: { name: "update_issue" } }),
    });
    const outcome = await Promise.race([
      response.then(() => "response"),
      new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 100)),
    ]);
    assert.equal(outcome, "response");
  } finally {
    release();
    await rm(root, { recursive: true, force: true });
  }
});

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
