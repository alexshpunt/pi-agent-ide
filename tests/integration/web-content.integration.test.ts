import { createServer } from "node:http";

import { expect, test } from "vitest";

import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const ARTICLE = `<!doctype html><title>Fixture page</title><nav>Menu</nav><article><h1>Heading</h1><p>${"This paragraph is long enough for an article. ".repeat(12)}</p><p><a href="next">Next page</a></p></article>`;

test("a script reads pages, texts, pictures and failures of the web", async () => {
  const server = createServer((request, response) => {
    const answer = (type: string, body: string | Buffer, status = 200) =>
      response.writeHead(status, { "content-type": type }).end(body);
    if (request.url === "/old") response.writeHead(302, { location: "/book/page" }).end();
    else if (request.url === "/book/page") answer("text/html", ARTICLE);
    else if (request.url === "/data.json") answer("application/json", '{"a":[1,2]}');
    else if (request.url === "/empty") answer("text/plain", "");
    else if (request.url === "/dot.png") answer("image/png", PNG);
    else if (request.url === "/file.zip") answer("application/zip", Buffer.from([80, 75, 0, 255]));
    else answer("text/plain", "gone", 404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  const url = `http://127.0.0.1:${address.port}`;
  try {
    await withTempWorkspace(async (cwd) => {
      const { outputs, failed } = await runScripts({
        testFile: import.meta.filename,
        cwd,
        scripts: [
          `const page = await read("${url}/old");
text(page);
text(JSON.stringify({ json: JSON.parse(await read("${url}/data.json")), empty: await read("${url}/empty") }));
for (const name of ["file.zip", "absent"]) await read("${url}/" + name).catch(error => text(name + " FAILED " + error.message));
image(await read("${url}/dot.png"));`,
        ],
      });
      const output = outputs[0] ?? "";
      expect(failed, output).toEqual([false]);
      expect(output).toContain("# Heading");
      // A relative link starts at the page after the redirect.
      expect(output).toContain(`${url}/book/next`);
      expect(output).toContain('{"json":{"a":[1,2]},"empty":""}');
      expect(output).toMatch(/file\.zip FAILED .*curl/u);
      expect(output).toMatch(/absent FAILED .*404/u);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}, 120_000);
