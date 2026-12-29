import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { PiRun } from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { runScripts } from "#integration/support/run-script.ts";

const SETTINGS = ".pi/pi-agent-ide/extensions.json";

test("an edit in another project succeeds while the only TypeScript server slot is in use", async () => {
  const root = path.resolve(".agents/tmp/typescript-server-limit");
  await mkdir(root, { recursive: true });
  const workspace = await mkdtemp(path.join(root, "workspace-"));
  // Sibling projects, as two checkouts are: each gets a server of its own.
  const [cwd, other] = [path.join(workspace, "first"), path.join(workspace, "second")];
  // The servers of this machine are counted in the temporary directory; a short one of its own
  // keeps other runs out of the count and the socket path within the system limit.
  const temporary = await mkdtemp(path.join(os.tmpdir(), "lsp-limit-"));
  const files = {
    [SETTINGS]: JSON.stringify({ preferences: { "lsp.typescript.max-instances": "1" } }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { strict: true, noEmit: true },
      include: ["value.ts"],
    }),
    "value.ts": 'export const value: number = "bad";\n',
  };
  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(other, file)), { recursive: true });
      await writeFile(path.join(other, file), content);
    }
    const target = JSON.stringify(path.join(other, "value.ts"));
    const { run, outputs, failed } = await runScripts({
      testFile: import.meta.filename,
      cwd,
      files,
      environment: { TMPDIR: temporary, PI_AGENT_IDE_LSP_LINGER_MS: "100" },
      scripts: [
        `await edit("value.ts", text => text.replace("bad", "worse")); await bash("sleep 7");`,
        `await edit(${target}, text => text.replace('"bad"', "0"));`,
        // New errors are delivered in batches, 5 seconds after the first finding.
        'await bash("sleep 7");',
      ],
    });

    expect(failed, outputs.join("\n")).toEqual([false, false, false]);
    expect(await readFile(path.join(other, "value.ts"), "utf8")).toContain("= 0;");
    // The edit brings no message about a server that did not start.
    const { session } = await PiRun.open(run.artifacts.run);
    const told = (session ?? "")
      .split("\n")
      .filter((line) => line.includes('"customType":"ide-diagnostics"'));
    expect(told.join("\n")).not.toContain("lsp.typescript.max-instances");
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
}, 120_000);
