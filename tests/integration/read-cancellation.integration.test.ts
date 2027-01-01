import { createServer } from "node:http";
import { expect, test } from "vitest";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";

test("a cancelled read of a web page gives no text, and the next read works", async () => {
  let slowRequests = 0;
  let interrupted = false;
  const server = createServer((request, response) => {
    if (request.url === "/slow") {
      slowRequests += 1;
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("unfinished source bytes\n");
      response.on("close", () => {
        interrupted = !response.writableEnded;
      });
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("complete source\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing server port");
  const source = `http://127.0.0.1:${address.port}/slow`;
  try {
    await withTempWorkspace(async (cwd) => {
      const { run, outputs, failed } = await runScripts({
        testFile: import.meta.filename,
        cwd,
        scripts: [
          `// @options: {"timeout_ms": 1000}
const result = await read(${JSON.stringify(source)});
store("unfinished", result);
text(result);`,
          `if (load("unfinished") !== undefined) throw Error("The unfinished text was stored");
return await read(${JSON.stringify(source.replace("/slow", "/ok"))});`,
        ],
      });
      expect(failed, outputs.join("\n")).toEqual([true, false]);
      expect(outputs[0]).toContain("read (cancelled)");
      expect(outputs[1]).toContain("complete source");
      expect(slowRequests).toBe(1);
      expect(interrupted).toBe(true);
      expect(run.tuiRenderedOutput + outputs.join("\n")).not.toContain("unfinished source bytes");
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
