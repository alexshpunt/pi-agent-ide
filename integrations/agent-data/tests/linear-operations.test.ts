import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createLinearOperations } from "#agent-data/linear/operations.ts";

afterEach(() => vi.unstubAllEnvs());

/** Runs the work with a program `linear-axi` in PATH. `input` and `args` exist in its script. */
async function withProgram(
  script: string,
  work: (operations: ReturnType<typeof createLinearOperations>) => Promise<void>,
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "linear-operations-"));
  try {
    const program = path.join(cwd, "linear-axi");
    await writeFile(
      program,
      `#!${process.execPath}
const args = process.argv.slice(2);
const input = JSON.parse(require("node:fs").readFileSync(args.at(-1), "utf8"));
${script}`,
    );
    await chmod(program, 0o755);
    vi.stubEnv("PATH", cwd);
    await work(createLinearOperations({ workspace: "example", cwd }));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("an operation names its source and gives its data", async () => {
  await withProgram(
    `const data = JSON.stringify(JSON.stringify({ source: process.env.LINEAR_USAGE_SOURCE, ...input }));
console.log(\`invocation:\\n  workspace: \${args[4]}\\n  operation: \${args[2]}\\n  effect: applied\\n  data: \${data}\`);`,
    async (operations) => {
      expect(await operations.invoke("get_issue", { id: "ENG-1" })).toEqual({
        effect: "applied",
        data: { source: "task", id: "ENG-1" },
      });
    },
  );
});

test.each([
  ["get_issue", "LINEAR_OPERATION_TIMEOUT", "not-applied"],
  ["save_issue", "LINEAR_OPERATION_TIMEOUT", "unknown"],
  ["save_issue", "LINEAR_WORKSPACE_AUTH_REQUIRED", "not-applied"],
])("a failed %s with %s has the effect %s", async (operation, error, effect) => {
  await withProgram(`console.log("error: ${error}"); process.exitCode = 1;`, async (operations) => {
    expect(await operations.invoke(operation, {})).toEqual({ effect, error });
  });
});

test("a list follows the pages up to its limit and keeps the complete descriptions", async () => {
  await withProgram(
    `const { filter, first, after } = input.variables;
const start = Number(after ?? 0);
const nodes = Array.from({ length: first }, (_, index) => ({
  id: "ENG-" + (start + index), title: JSON.stringify(filter), description: "x".repeat(2000),
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", url: "https://linear.example",
  state: { name: "Done", type: "completed" }, assignee: null, labels: { nodes: [{ name: "Bug" }] },
}));
const pageInfo = { hasNextPage: true, endCursor: String(start + first) };
console.log(JSON.stringify({ graphql: { ok: true, data: { issues: { nodes, pageInfo } } } }));`,
    async (operations) => {
      const filter = { team: "ENG", query: "Parser strings" };
      const { data } = await operations.issues(filter, { limit: 70 });
      const { issues, ...rest } = data as { issues: Record<string, unknown>[] };
      expect(rest).toEqual({ hasNextPage: true, cursor: "70" });
      expect(issues).toHaveLength(70);
      expect(issues[69]).toMatchObject({
        id: "ENG-69",
        description: "x".repeat(2000),
        status: "Done",
        statusType: "completed",
        labels: ["Bug"],
      });
      const { and } = JSON.parse(String(issues[0]?.["title"])) as { and: unknown[] };
      expect(and).toHaveLength(2);
    },
  );
});
