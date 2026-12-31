import { getProviderSystemPrompt } from "pi-coding-agent-test";
import { expect, test } from "vitest";

import { runScripts } from "#integration/support/run-script.ts";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";

test("a source gives a script the file behind its address, of any size", async () => {
  await withTempWorkspace(async (cwd) => {
    const filler = `${"x".repeat(1023)}\n`.repeat(33 * 1024);
    const { run, outputs } = await runScripts({
      cwd,
      testFile: import.meta.filename,
      extensions: ["tests/integration/fixtures/log-source.ts"],
      files: { "small.log": "one\r\ntwo\r\n", "large.log": `first\n${filler}last\n` },
      scripts: [
        `return JSON.stringify([await read("log:"), await read("log:small")])`,
        `return await read("log:large", { filter: line => !line.startsWith("x"), map: (line, i) => i + ":" + line })`,
        `const reason = (promise) => promise.then(() => "done", error => error.message);
return JSON.stringify([await reason(read("log:large")), await reason(read("log:none")), await reason(edit("log:small", () => "gone")), await reason(write("log:small", "gone")), await read("small.log")])`,
      ],
    });
    expect(getProviderSystemPrompt(run)).toContain("log:NAME");
    expect(outputs[0]).toContain(JSON.stringify(["log:NAME gives one log.", "one\ntwo\n"]));
    expect(outputs[1]).toContain("0:first");
    expect(outputs[1]).toContain(`${33 * 1024 + 1}:last`);
    const [large, missing, edited, written, kept] = JSON.parse(
      String(outputs[2]?.split("\n").at(-1)),
    ) as string[];
    expect(large).toMatch(/log:large.*filter/u);
    expect(missing).toMatch(/^log:none/u);
    expect(edited).toMatch(/read-only/u);
    expect(written).toMatch(/read-only/u);
    expect(kept).toBe("one\ntwo\n");
  });
}, 100_000);
