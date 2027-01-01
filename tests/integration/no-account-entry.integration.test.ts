import path from "node:path";

import { expect, test } from "vitest";

import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";

const preload = path.resolve("tests/integration/fixtures/no-account-entry-preload.mjs");

test.runIf(process.platform !== "win32")(
  "loads and runs its tools when the current user has no account entry",
  async () => {
    await withTempWorkspace(async (cwd) => {
      const { outputs, failed } = await runScripts({
        testFile: import.meta.filename,
        cwd,
        files: { "note.txt": "hello\n" },
        // Without SHELL the terminal would ask the account database for the user's shell.
        environment: { NODE_OPTIONS: `--import=${preload}`, SHELL: "" },
        scripts: ['text(await read("note.txt")); text((await bash("printf shell-ok")).output);'],
      });
      expect(failed, outputs[0]).toEqual([false]);
      expect(outputs[0]).toContain("hello");
      expect(outputs[0]).toContain("shell-ok");
    });
  },
  120_000,
);
