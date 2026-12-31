import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getProviderSystemPrompt,
  PiIntegrationTest,
  text,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";

const rules = (prompt: string): string[] => {
  const match = /^<rules>\n([\s\S]*?)\n<\/rules>$/mu.exec(prompt);
  if (!match?.[1]) throw new Error("System prompt has no rules section");
  return match[1].split("\n");
};

test.each([{ forced: false }, { forced: true }])(
  "the IDE keeps the rules of the prompt: forced prompt $forced",
  async ({ forced }) => {
    const root = path.resolve(".tmp/prompt-rules");
    await mkdir(root, { recursive: true });
    const cwd = await mkdtemp(path.join(root, "run-"));
    try {
      const result = await new PiIntegrationTest({
        testName: `prompt-rules-${forced}`,
        cwd,
        environment: { PROMPT_RULES_FORCE: forced ? "1" : "0" },
        extensions: [
          path.resolve("tests/integration/fixtures/prompt-rules-baseline.ts"),
          path.resolve("src/pi-agent-ide.ts"),
          "builtin:codemode",
          "builtin:tool-search",
        ],
        conversation: [assistantMessage([text("Done")])],
      }).run("Continue.");
      const baseline = await readFile(path.join(cwd, "baseline-prompt.txt"), "utf8");
      const prompt = getProviderSystemPrompt(result);
      expect(rules(prompt)).toEqual(rules(baseline));
      const kept = forced ? `${baseline}\nfixture extension guidance` : "";
      expect(prompt.slice(0, kept.length)).toBe(kept);
      for (const name of ["read", "edit", "bash", "tmux", "lsp"])
        expect(prompt).toContain(`declare function ${name}(`);
      // The modules add these lines while Pi starts.
      expect(prompt).toContain("github:");
      expect(prompt).toMatch(/^declare function write\(.*\n\/\/ /mu);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
  120_000,
);
