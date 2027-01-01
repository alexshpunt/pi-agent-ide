import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";

import { installFakeGitHub, type FakeGitHubState } from "./fake-github.ts";

const ISSUE = "repos/acme/shop/issues/7";
const ADDRESS = "github:acme/shop/issues/7";

/** Runs a Codemode script in Pi with a `gh` that answers from this state. */
async function runScript(
  state: FakeGitHubState,
  script: string,
  check: (output: string, stored: (endpoint: string) => Promise<unknown>) => Promise<void>,
) {
  await using work = await mkdtempDisposable(path.join(tmpdir(), "github-work-"));
  // pi-test copies the work folder back after the run, so the state must be in another one.
  await using service = await mkdtempDisposable(path.join(tmpdir(), "github-service-"));
  const cwd = work.path;
  const github = await installFakeGitHub(service.path, state);
  await writeFile(path.join(cwd, "notes.md"), "Seen twice.\n");
  const run = await new PiIntegrationTest({
    testName: "github-addresses",
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    rawMode: false,
    isolateUserResources: true,
    environment: github.environment,
    extensions: [
      path.resolve("src/pi-agent-ide.ts"),
      path.resolve("integrations/github/src/index.ts"),
      "builtin:codemode",
    ],
    tools: ["read", "bash", "edit", "write", "codemode"],
    timeoutMs: 60_000,
    conversation: [
      assistantMessage([toolCall({ id: "run", name: "codemode", arguments: { code: script } })], {
        stopReason: "toolUse",
      }),
      assistantMessage([text("Done.")]),
    ],
  }).run("Work with the issue");
  const output = getToolResultText(run, "run");
  expect(getToolExecution(run, "run").isError, output).toBe(false);
  await check(output, github.text);
}

test("a script reads, searches, edits and creates texts of GitHub", async () => {
  const body = "Steps:\r\n1. Open\r\n2. Close\r\n";
  await runScript(
    {
      texts: { [ISSUE]: { title: "Crash", body }, [`${ISSUE}/comments`]: [] },
      search: [
        {
          repository_url: "https://api.github.com/repos/acme/shop",
          number: 7,
          title: "Crash",
          body,
        },
      ],
    },
    `const address = "${ADDRESS}";
const [notes, before] = await Promise.all([read("notes.md"), read(address)]);
await edit(address, text => text.replace("1. Open\\n2. Close", "1. Close") + notes);
const comment = await write(address + "/comments/new", "Reproduced.");
await edit(comment, text => text + " Twice.");
const { output } = await bash("rg -c Close", { stdin: await read("github:acme/shop?query=Close") });
return JSON.stringify({ before, comment, after: await read(comment), found: output.trim() });`,
    async (output, stored) => {
      const result = JSON.parse(/^\{.*\}$/mu.exec(output)?.[0] ?? "{}") as Record<string, string>;
      expect(result, output).toEqual({
        before: "Steps:\n1. Open\n2. Close\n",
        comment: "github:acme/shop/issues/comments/9000",
        after: "Reproduced. Twice.",
        found: "1",
      });
      expect(await stored(ISSUE)).toMatchObject({
        body: "Steps:\r\n1. Close\r\nSeen twice.\r\n",
      });
    },
  );
}, 90_000);

test("an edit keeps the change that another person made in the meantime", async () => {
  await runScript(
    {
      texts: { [ISSUE]: { title: "Crash", body: "one\ntwo\n" } },
      edits: { [ISSUE]: { afterReads: 1, change: { body: "one\ntwo\ntheirs\n" } } },
    },
    `await edit("${ADDRESS}", text => text.replace("one", "ONE"));`,
    async (output, stored) => {
      expect(await stored(ISSUE), output).toMatchObject({ body: "ONE\ntwo\ntheirs\n" });
    },
  );
}, 90_000);

test("a failed call says what is wrong and if something was written", async () => {
  await runScript(
    { texts: { [ISSUE]: { title: "Crash", body: "one" }, [`${ISSUE}/comments`]: [] } },
    `const reasons = [];
const attempt = async work => { try { await work(); reasons.push("no error"); } catch (error) { reasons.push(error.message); } };
await attempt(() => read("github:acme/shop/issues/8"));
await attempt(() => edit("github:acme/shop/issues/8", text => text + "x"));
await attempt(() => edit("${ADDRESS}/comments", text => text + "x"));
await attempt(() => write("${ADDRESS}/title", ""));
return JSON.stringify(reasons);`,
    async (output, stored) => {
      const reasons = JSON.parse(/^\[.*\]$/mu.exec(output)?.[0] ?? "[]") as string[];
      expect(reasons).toHaveLength(4);
      const [read, missing, list, title] = reasons;
      // An unreadable text must not look like a file that `write` could create.
      expect(missing).toBe(read);
      expect(read).toContain("github:acme/shop/issues/8");
      expect(list).toContain(`${ADDRESS}/comments`);
      expect(title).toContain("too short");
      expect(await stored(ISSUE)).toMatchObject({ title: "Crash", body: "one" });
    },
  );
}, 90_000);
