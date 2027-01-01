import { mkdtempDisposable } from "node:fs/promises";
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

import { installFakeLinear, type FakeLinearState } from "./fake-linear.ts";

type Stored = Awaited<ReturnType<typeof installFakeLinear>>["text"];

/** Runs a Codemode script in Pi with a `linear-axi` that answers from this state. */
async function runScript(
  state: FakeLinearState,
  script: string,
  check: (output: string, stored: Stored) => Promise<void>,
) {
  await using work = await mkdtempDisposable(path.join(tmpdir(), "linear-work-"));
  // pi-test copies the work folder back after the run, so the state must be in another one.
  await using service = await mkdtempDisposable(path.join(tmpdir(), "linear-service-"));
  const cwd = work.path;
  const linear = await installFakeLinear(service.path, state);
  const run = await new PiIntegrationTest({
    testName: "linear-addresses",
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    rawMode: false,
    isolateUserResources: true,
    environment: linear.environment,
    extensions: [
      path.resolve("src/pi-agent-ide.ts"),
      path.resolve("integrations/linear/src/index.ts"),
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
  await check(output, linear.text);
}

test("a script reads, searches, edits and creates texts of Linear", async () => {
  await runScript(
    { texts: { "ENG-7": { title: "Crash", text: "1. Open\n2. Close" } } },
    `const before = await read("linear:ENG-7");
await edit("linear:ENG-7", text => text.replace("1. Open", "1. Start"));
await edit("linear:ENG-7/title", title => title + " at start");
const comment = await write("linear:ENG-7/comments/new", "Reproduced.");
await edit(comment, text => text + " Twice.");
const { output } = await bash("rg -c Twice", { stdin: await read("linear:?query=twice") });
const talk = await read("linear:ENG-7/comments");
return JSON.stringify({ before, listed: talk.includes(comment), after: await read(comment), found: output.trim() });`,
    async (output, stored) => {
      const result = JSON.parse(/^\{.*\}$/mu.exec(output)?.[0] ?? "{}") as unknown;
      expect(result, output).toEqual({
        before: "1. Open\n2. Close",
        listed: true,
        after: "Reproduced. Twice.",
        found: "1",
      });
      expect(await stored("ENG-7")).toMatchObject({
        title: "Crash at start",
        text: "1. Start\n2. Close",
      });
    },
  );
}, 90_000);

test("an edit keeps the change that another person made in the meantime", async () => {
  await runScript(
    {
      texts: { "ENG-7": { title: "Crash", text: "one\ntwo\n" } },
      edits: { "ENG-7": { afterReads: 1, text: "one\ntwo\ntheirs\n" } },
    },
    `await edit("linear:ENG-7", text => text.replace("one", "ONE"));`,
    async (output, stored) => {
      expect(await stored("ENG-7"), output).toMatchObject({ text: "ONE\ntwo\ntheirs\n" });
    },
  );
}, 90_000);

test("a failed call says what is wrong", async () => {
  await runScript(
    { texts: { "ENG-7": { title: "Crash", text: "one" } } },
    `const reasons = [];
const attempt = async work => { try { await work(); reasons.push("no error"); } catch (error) { reasons.push(error.message); } };
await attempt(() => read("linear:ENG-8"));
await attempt(() => edit("linear:ENG-8", text => text + "x"));
await attempt(() => write("linear:ENG-7/title", ""));
return JSON.stringify(reasons);`,
    async (output, stored) => {
      const reasons = JSON.parse(/^\[.*\]$/mu.exec(output)?.[0] ?? "[]") as string[];
      expect(reasons).toHaveLength(3);
      const [read, missing, title] = reasons;
      expect(read).toContain("linear:ENG-8");
      // An unreadable text must not look like a file that `write` could create.
      expect(missing).toBe(read);
      expect(title).toContain("rejected");
      expect(await stored("ENG-7")).toMatchObject({ title: "Crash" });
    },
  );
}, 90_000);
