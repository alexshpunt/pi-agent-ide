/// <reference types="node" />
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { usageFetch } from "#axi/usage-fetch.ts";
import { readLinearUsage } from "#axi/usage-log.ts";
import { makeRuntime, run } from "#axi/cli.ts";
import { NamedConnections } from "#axi/named-connections.ts";
import { createHash } from "node:crypto";

void test("fake Linear GraphQL and MCP traffic appears in the shared usage command", async () => {
  const root = await mkdtemp(join(tmpdir(), "linear-usage-test-"));
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "application/json",
      "x-complexity": "17",
      "x-ratelimit-requests-limit": "2500",
      "x-ratelimit-requests-remaining": "2489",
      "x-ratelimit-requests-reset": "1800000000000",
      "x-ratelimit-complexity-limit": "3000000",
      "x-ratelimit-complexity-remaining": "2999000",
      "x-ratelimit-complexity-reset": "1800000000000",
    });
    response.end(JSON.stringify({ data: {} }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const env = {
    PI_CODING_AGENT_DIR: root,
    LINEAR_AXI_GRAPHQL_URL: `${endpoint}/graphql`,
    LINEAR_USAGE_SOURCE: "pi-agent-linear",
  };
  const observed = usageFetch({ env, mcpUrl: `${endpoint}/mcp`, identity: async () => "viewer-1" });
  try {
    await observed(`${endpoint}/graphql`, { method: "POST", body: "{}" });
    await observed(`${endpoint}/mcp`, {
      method: "POST",
      body: JSON.stringify({
        method: "tools/call",
        params: { name: "list_issues", arguments: { secret: "not-logged" } },
      }),
    });
    const directory = join(root, "linear-usage");
    const report = readLinearUsage({ directory });
    const native = report.entries.find((row) => row.path === "graphql");
    const mcp = report.entries.find((row) => row.path === "mcp");
    assert.ok(native);
    assert.ok(mcp);
    assert.equal(native.lastHour.calls, 1);
    assert.equal(native.lastHour.complexity, 17);
    assert.equal(mcp.tool, "list_issues");
    assert.equal(mcp.lastDay.calls, 1);
    assert.equal(mcp.lastDay.complexity, null);
    assert.equal(report.budgets[0]?.quota["requests-remaining"], 2489);
    assert.equal(report.budgets[0]?.quota["complexity-remaining"], 2999000);
    const runtime = await makeRuntime({ env, cwd: root, stdout: process.stdout });
    const output = await run(["usage"], runtime);
    const commandReport = JSON.parse(output) as typeof report;
    assert.deepEqual(commandReport, report);
    assert.ok(!JSON.stringify(report).includes("not-logged"));
  } finally {
    server.close();
    await once(server, "close");
    await rm(root, { recursive: true, force: true });
  }
});

void test("importing a different credential never charges its verification to the selected identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "linear-usage-import-"));
  const viewer = (id: string) => ({
    data: {
      viewer: { id, name: id, organization: { id: "org", name: "Fixture", urlKey: "fixture" } },
    },
  });
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "application/json",
      "x-complexity": "7",
      "x-ratelimit-requests-remaining": "42",
    });
    response.end(JSON.stringify(viewer("viewer-b")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = {
    PI_CODING_AGENT_DIR: root,
    LINEAR_AXI_CONNECTION_FILE: join(root, "connection.json"),
    LINEAR_AXI_GRAPHQL_URL: `http://127.0.0.1:${address.port}/graphql`,
  };
  try {
    const manager = new NamedConnections({
      env,
      fetchImpl: async () => new Response(JSON.stringify(viewer("viewer-a"))),
    });
    const selected = await manager.importCredential({
      type: "api-key",
      token: "token-a",
      name: "A",
    });
    assert.ok(selected.connectionId);
    await manager.setDefault(selected.connectionId);
    const runtime = await makeRuntime({ env, cwd: root, stdout: process.stdout });
    assert.ok(runtime.connection);
    await runtime.connection.importCredential({ type: "api-key", token: "token-b" });
    const report = readLinearUsage({ directory: join(root, "linear-usage") });
    const selectedHash = createHash("sha256").update("viewer-a").digest("hex");
    assert.equal(
      report.entries.reduce((sum, entry) => sum + entry.lastHour.calls, 0),
      1,
    );
    assert.ok(report.entries.every((entry) => entry.identity !== selectedHash));
    assert.ok(report.budgets.every((budget) => budget.identity !== selectedHash));
  } finally {
    server.close();
    await once(server, "close");
    await rm(root, { recursive: true, force: true });
  }
});

void test("background quota probe uses the selected connection and reserves only one request", async () => {
  const root = await mkdtemp(join(tmpdir(), "linear-probe-test-"));
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(200, {
      "content-type": "application/json",
      "x-complexity": "2",
      "x-ratelimit-requests-remaining": "42",
    });
    response.end(JSON.stringify({ data: { rateLimitStatus: { __typename: "RateLimitStatus" } } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = {
    PI_CODING_AGENT_DIR: root,
    LINEAR_AXI_CONNECTION_FILE: join(root, "connection.json"),
    LINEAR_AXI_GRAPHQL_URL: `http://127.0.0.1:${address.port}/graphql`,
  };
  try {
    const manager = new NamedConnections({
      env,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: {
              viewer: {
                id: "viewer",
                name: "Fixture",
                organization: { id: "org", name: "Fixture", urlKey: "fixture" },
              },
            },
          }),
        ),
    });
    const imported = await manager.importCredential({
      type: "api-key",
      token: "fixture-token",
      name: "Fixture",
    });
    assert.ok(imported.connectionId);
    await manager.setDefault(imported.connectionId);
    const runtime = await makeRuntime({ env, cwd: root, stdout: process.stdout });
    await run(["usage-probe"], runtime);
    await run(["usage-probe"], runtime);
    assert.equal(requests, 1);
    const report = readLinearUsage({ directory: join(root, "linear-usage") });
    assert.equal(
      report.entries.find((entry) => entry.source === "linear-usage-probe")?.lastHour.complexity,
      2,
    );
    assert.equal(report.budgets[0]?.quota["requests-remaining"], 42);
  } finally {
    server.close();
    await once(server, "close");
    await rm(root, { recursive: true, force: true });
  }
});
