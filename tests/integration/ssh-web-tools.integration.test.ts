import { once } from "node:events";
import { createServer } from "node:http";

import { createCanvas } from "@napi-rs/canvas";
import { getToolResultMessage } from "pi-coding-agent-test";
import { expect, onTestFinished, test } from "vitest";

import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";

import { startSshWebFixture } from "./support/ssh-web-fixture.ts";

const host = "http://pages.invalid";
const page =
  '<!doctype html><article><h1>Café page</h1><p>Value 42</p><a href="./detail">Detail</a></article>';
const picture = createCanvas(4, 3).toBuffer("image/png");

test("a machine loads the pages and pictures of web:ssh:// addresses, and plain addresses stay local", async () => {
  const requests: string[] = [];
  // Only the machine uses this proxy, so a page of the invalid host proves who asked for it.
  const proxy = createServer((request, response) => {
    requests.push(request.url ?? "");
    const isPicture = request.url?.endsWith("/media.png") === true;
    response.writeHead(200, { "content-type": isPicture ? "image/png" : "text/html" });
    response.end(isPicture ? picture : page);
  });
  proxy.listen(0, "127.0.0.1");
  onTestFinished(async () => {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  });
  await once(proxy, "listening");
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("No address of the proxy");
  const local = `http://127.0.0.1:${address.port}`;
  const fixture = await startSshWebFixture(local);
  onTestFinished(() => fixture.stop());

  await withTempWorkspace(async (cwd) => {
    const { run, outputs, failed } = await runScripts({
      testFile: import.meta.filename,
      cwd,
      targets: [
        {
          id: "fixture",
          host: "fixture",
          workspace: fixture.workspace,
          configFile: fixture.config,
        },
      ],
      scripts: [
        `text("machine: " + await read("web:ssh://fixture/${host}/static?value=42#section"));
text("local: " + await read("${local}/static"));
await read("web:ssh://missing/${host}/static").catch(error => text("STOP " + error.message));
image(await read("web:ssh://fixture/${host}/media.png"));`,
      ],
    });
    expect(failed, outputs[0]).toEqual([false]);
    expect(outputs[0]).toMatch(/machine: [^]*Café page[^]*local: [^]*Café page/u);
    expect(outputs[0]).toContain(`${host}/detail`);
    expect(outputs[0]).toMatch(/STOP .*missing/u);
    expect(
      getToolResultMessage(run, "script-0").content.filter((block) => block.type === "image"),
    ).toHaveLength(1);
    expect(requests).toContain("/static");
    expect(requests).toContain(`${host}/static?value=42`);
  });
}, 60_000);
