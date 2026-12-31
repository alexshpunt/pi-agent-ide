import os from "node:os";

import { expect, test } from "vitest";

import { openChat } from "#src/codemode/chat.ts";
import { describeTool } from "#src/codemode/describe-tool.ts";
import { scriptToolDescription } from "#src/codemode/script-tool.ts";
import { USUAL_TOOLS } from "#src/program/describe-command.ts";

const fail = (error: unknown): never => {
  throw error;
};

const functionsOf = (description: string) =>
  new Set([...description.matchAll(/^declare function (\w+)\(/gmu)].map(([, name]) => name));

test("the description comes from the modules and fits into Claude Code", async () => {
  const description = await describeTool(os.tmpdir(), "messages", fail);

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

test("each scheme that the description names shows its forms", async () => {
  const description = await describeTool(os.tmpdir(), "messages", fail);
  const [, examples = ""] = /read also takes (.*?)\. A scheme alone/u.exec(description) ?? [];
  const schemes = examples
    .split(", ")
    .flatMap((example) => /^(?!https?:|ssh:)\w+:/u.exec(example) ?? []);
  expect(schemes).toEqual(expect.arrayContaining(["github:", "linear:", "docs:"]));

  const chat = await openChat({ cwd: os.tmpdir(), sessionId: "schemes", onError: fail });
  try {
    for (const scheme of schemes) {
      const { content, isError } = await chat.run({ id: scheme, code: `return read("${scheme}")` });
      expect(isError, JSON.stringify(content)).toBe(false);
    }
  } finally {
    await chat.close();
  }
}, 60_000);
