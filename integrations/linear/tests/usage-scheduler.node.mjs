/// <reference types="node" />
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createLinearUsageScheduler } from "#linear/usage-scheduler.ts";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { axiTesting } from "#linear-tests/fixtures/package-root.ts";

/**
 * The part of the backend's test surface that this file uses; the package ships no types.
 * @typedef {{ client: { callTool(name: string, input: object): Promise<{ content: { text: string }[] }>; close(): Promise<void> } }} Runtime
 * @typedef {{
 *   importCredential(input: object): Promise<{ connectionId?: string }>;
 *   setDefault(id: string): Promise<unknown>;
 * }} Connections
 */
const { makeRuntime, NamedConnections, run } =
  /**
   * @type {{
   *   makeRuntime(options: object): Promise<Runtime>;
   *   NamedConnections: new (options: object) => Connections;
   *   run(args: string[], runtime: Runtime): Promise<string>;
   * }}
   */ (await import(axiTesting));

void test("the session probes in the background without overlap and stops on shutdown", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  /** @type {AbortSignal[]} */
  const calls = [];
  /** @type {() => void} */
  let finish;
  const pending = new Promise(
    /** @param {(value?: void) => void} resolve */ (resolve) => {
      finish = resolve;
    },
  );
  const scheduler = createLinearUsageScheduler(async (signal) => {
    calls.push(signal);
    await pending;
  });
  try {
    scheduler.start();
    assert.equal(calls.length, 0);
    mock.timers.tick(30_000);
    await Promise.resolve();
    assert.equal(calls.length, 1);
    mock.timers.tick(600_000);
    await Promise.resolve();
    assert.equal(calls.length, 1);
    scheduler.stop();
    assert.equal(calls[0].aborted, true);
    finish();
    await pending;
    await Promise.resolve();
    mock.timers.tick(600_000);
    await Promise.resolve();
    assert.equal(calls.length, 1);
  } finally {
    scheduler.stop();
    mock.timers.reset();
  }
});

void test("probe failures do not stop later measurements or keep a stopped session alive", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const scheduler = createLinearUsageScheduler(async () => {
    calls++;
    throw new Error("probe failed");
  });
  try {
    scheduler.start();
    mock.timers.tick(30_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(calls, 1);
    mock.timers.tick(300_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(calls, 2);
    scheduler.stop();
    mock.timers.tick(300_000);
    assert.equal(calls, 2);
  } finally {
    scheduler.stop();
    mock.timers.reset();
  }
});

void test("a stalled scheduled quota probe never holds an applied MCP mutation response", async () => {
  const root = await mkdtemp(join(tmpdir(), "linear-probe-mutation-"));
  /** @type {import('node:http').ServerResponse | undefined} */
  let probeResponse;
  /** @type {() => void} */
  let signalArrival;
  const arrived = new Promise((resolve) => {
    signalArrival = resolve;
  });
  const server = createServer((request, response) => {
    if (request.url === "/graphql") {
      probeResponse = response;
      signalArrival();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (part) => {
      body += part;
    });
    request.on("end", () => {
      const message = /** @type {{ id?: number; method?: string }} */ (JSON.parse(body));
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            }
          : { content: [{ type: "text", text: "mutation applied" }] };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const env = {
    PI_CODING_AGENT_DIR: root,
    LINEAR_AXI_CONNECTION_FILE: join(root, "connection.json"),
    LINEAR_AXI_GRAPHQL_URL: `${base}/graphql`,
    LINEAR_AXI_MCP_URL: `${base}/mcp`,
  };
  /** @type {Promise<string> | undefined} */
  let runningProbe;
  const scheduler = createLinearUsageScheduler(async () => {
    runningProbe = run(
      ["usage-probe"],
      await makeRuntime({ env, cwd: root, stdout: process.stdout }),
    );
    await runningProbe;
  });
  /** @type {Runtime | undefined} */
  let runtime;
  /** @template T @param {Promise<T>} promise @returns {Promise<T>} */
  async function promptly(promise) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise(
          /** @param {(value: never) => void} _resolve @param {(error: Error) => void} reject */ (
            _resolve,
            reject,
          ) => {
            timer = setTimeout(() => reject(new Error("request timed out")), 1000);
          },
        ),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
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
    runtime = await makeRuntime({ env, cwd: root, stdout: process.stdout });
    const first = await promptly(runtime.client.callTool("update_issue", { id: "one" }));
    assert.equal(first.content[0].text, "mutation applied");

    mock.timers.enable({ apis: ["setTimeout"] });
    scheduler.start();
    mock.timers.tick(30_000);
    mock.timers.reset();
    await promptly(arrived);
    assert.ok(probeResponse && !probeResponse.writableEnded);
    const second = await promptly(runtime.client.callTool("update_issue", { id: "two" }));
    assert.equal(second.content[0].text, "mutation applied");
    assert.equal(probeResponse.writableEnded, false);
  } finally {
    mock.timers.reset();
    scheduler.stop();
    probeResponse?.end(
      JSON.stringify({ data: { rateLimitStatus: { __typename: "RateLimitStatus" } } }),
    );
    await runningProbe?.catch(() => {});
    await runtime?.client.close();
    server.closeAllConnections();
    server.close();
    await once(server, "close");
    await rm(root, { recursive: true, force: true });
  }
});
