import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { type Chat, openChat } from "#src/codemode/chat.ts";

const WAIT = { timeout: 15_000, interval: 20 };
vi.setConfig({ testTimeout: 30_000 });
const errors: unknown[] = [];
let folder: string;
let chat: Chat;
let count = 0;
/** What the agent got without a script. */
let woken: string[];
/** Decides whether the agent gets a message now. */
let takes: () => Promise<boolean>;

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "codemode-waker-"));
  woken = [];
  takes = async () => true;
  chat = await openChat({
    cwd: folder,
    sessionId: path.basename(folder),
    onError: (error) => errors.push(error),
    async wake(messages) {
      const text = messages.map(({ content }) => content).join("\n");
      const isTaken = await takes();
      if (isTaken) woken.push(text);
      return isTaken;
    },
  });
});

afterEach(async () => {
  await chat.close();
  await rm(folder, { recursive: true, force: true });
  if (errors.length > 0) throw new AggregateError(errors.splice(0), "The modules reported errors");
});

async function run(code: string): Promise<string> {
  const { content } = await chat.run({ id: `script-${++count}`, code });
  return content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
}

/** A command that ends after its script. The call itself waits for a shorter one. */
const command = (name: string) =>
  `await bash("sleep 3; echo ${name}-ended", { background: true });`;

test("commands that end together after a script wake the agent once, and no result tells them again", async () => {
  await run(`await Promise.all(["first", "second"].map((name) =>
    bash("sleep 3; echo " + name + "-ended", { background: true })))`);
  await vi.waitUntil(() => woken.length > 0, WAIT);
  expect(woken).toEqual([expect.stringMatching(/-ended[\s\S]*-ended/)]);
  expect(await run("return 1")).toBe("1");
});

test("the result of a running script takes the end of a command", async () => {
  await run(command("first"));
  expect(await run('await bash("sleep 5")')).toContain("first-ended");
  expect(await run("return 1")).toBe("1");
  expect(woken).toEqual([]);
});

test("a script that runs while the message is on its way does not tell it a second time", async () => {
  let answer: ((isTaken: boolean) => void) | undefined;
  takes = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  await run(command("first"));
  await vi.waitUntil(() => answer !== undefined, WAIT);
  expect(await run("return 1")).toBe("1");
  expect(chat.isBusy()).toBe(true);
  answer?.(true);
  await vi.waitUntil(() => woken.length > 0, WAIT);
  expect(await run("return 1")).toBe("1");
  expect(woken).toHaveLength(1);
});

test("the next result has a message that nobody took", async () => {
  const refused = vi.fn(async () => false);
  takes = refused;
  await run(command("first"));
  await vi.waitUntil(() => refused.mock.calls.length > 1, WAIT);
  expect(chat.state().messages).toHaveLength(1);
  expect(await run("return 1")).toContain("first-ended");
  takes = async () => true;
  expect(await run("return 1")).toBe("1");
  expect(woken).toEqual([]);
});
