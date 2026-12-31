import os from "node:os";

import { expect, test } from "vitest";

import { describeTool } from "#src/codemode/describe-tool.ts";
import { scriptToolDescription } from "#src/codemode/script-tool.ts";
import { USUAL_TOOLS } from "#src/program/describe-command.ts";

const functionsOf = (description: string) =>
  new Set([...description.matchAll(/^declare function (\w+)\(/gmu)].map(([, name]) => name));

test("the description comes from the modules and fits into Claude Code", async () => {
  const errors: unknown[] = [];
  const description = await describeTool(os.tmpdir(), "messages", (error) => errors.push(error));

  expect(errors).toEqual([]);
  expect(description.length).toBeLessThanOrEqual(4096);
  expect([...functionsOf(description)]).toEqual(
    expect.arrayContaining(["read", "edit", "write", "lsp", "bash", "tmux", "text", "store"]),
  );
  expect(description).toContain("github:owner/repo/issues/12");
  // A busy computer gets the text without the modules.
  const usual = functionsOf(scriptToolDescription(USUAL_TOOLS, "messages"));
  expect([...usual].filter((name) => !functionsOf(description).has(name))).toEqual([]);
  expect(usual.size).toBeGreaterThan(8);
}, 60_000);
