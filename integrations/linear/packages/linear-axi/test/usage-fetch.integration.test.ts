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
