import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createLinearOperations } from "#agent-data/linear/operations.ts";

test("task operations identify their source through the Linear backend", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "task-linear-source-"));
  try {
    await mkdir(path.join(cwd, ".pi"));
    const executable = path.join(cwd, "axi.mjs");
    await writeFile(
      executable,
      `
      const data = JSON.stringify(JSON.stringify({ source: process.env.LINEAR_USAGE_SOURCE }));
      process.stdout.write('invocation:\\n  workspace: example\\n  operation: get_issue\\n  effect: applied\\n  data: ' + data + '\\n');
    `,
    );
    await writeFile(path.join(cwd, ".pi", "linear.json"), JSON.stringify({ axiPath: executable }));
    const result = await createLinearOperations({ workspace: "example", cwd }).invoke("get_issue", {
      id: "ENG-1",
    });
    expect(result).toMatchObject({ effect: "applied", data: { source: "task" } });
    const module = "pi-agent-linear/src/operation-backend.ts";
    const { createLinearOperationBackend } = (await import(module)) as {
      createLinearOperationBackend: () => {
        invoke: (
          workspace: string,
          operation: string,
          input: Readonly<Record<string, unknown>>,
          cwd: string,
        ) => Promise<unknown>;
      };
    };
    const linear = await createLinearOperationBackend().invoke(
      "example",
      "get_issue",
      { id: "ENG-1" },
      cwd,
    );
    expect(linear).toMatchObject({ effect: "applied", data: { source: "pi-agent-linear" } });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
