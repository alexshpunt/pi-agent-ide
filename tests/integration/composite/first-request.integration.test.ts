import { getCurrentTools, type Message } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { getProviderSystemPrompt } from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";

/** The tools that the first request declares to the model. */
const declared = (messages: unknown): string[] =>
  getCurrentTools(messages as Message[]).map(({ name }) => name);
/** The functions that the system prompt explains. The part about `edit` also explains `write`. */
const explained = (prompt: string): string[] =>
  [...prompt.matchAll(/^<ide_script_(\w+)>$/gmu)].map((match) => match[1] ?? "").sort();

test.each([
  { machine: "no other machine", targets: [], shells: ["bash"] },
  {
    machine: "a Windows machine",
    targets: [{ id: "win", host: "192.0.2.10", os: "windows" as const, workspace: "C:/project" }],
    shells: ["bash", "powershell"],
  },
])(
  "the model starts with Codemode and the functions of the IDE: $machine",
  async ({ targets, shells }) => {
    await withTempWorkspace(async (cwd) => {
      const { run, outputs } = await runScripts({
        testFile: import.meta.filename,
        cwd,
        targets,
        scripts: [
          "return [...ALL_TOOLS.map(({ name }) => name), typeof write === 'function' && 'write'].sort().join()",
        ],
      });
      const prompt = getProviderSystemPrompt(run);
      expect(declared(run.providerRequests[0]?.messages)).toEqual(["codemode"]);
      expect(explained(prompt)).toEqual([...shells, "edit", "lsp", "read", "tmux"].sort());
      expect(outputs[0]?.trim().split("\n").at(-1)?.split(",")).toEqual(
        [...shells, "edit", "lsp", "read", "tmux", "write"].sort(),
      );
    });
  },
  120_000,
);
