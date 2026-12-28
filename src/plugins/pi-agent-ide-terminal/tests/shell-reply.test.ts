import { afterEach, expect, test } from "vitest";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { shellReply } from "#src/plugins/pi-agent-ide-terminal/src/shell-reply.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";

const managers: TerminalSessionManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) {
    for (const session of manager.list()) await manager.delete(session.source);
    await manager.dispose();
  }
});

const bash = resolveShellProfile("linux", { SHELL: "/bin/bash" });
const LIMIT = 1024 * 1024;

function start(command: string, shell = bash) {
  const manager = new TerminalSessionManager();
  managers.push(manager);
  const session = manager.start({ command, background: false, cwd: process.cwd(), shell });
  return { manager, session };
}

/** The reply for a command that ended. */
async function replyOf(command: string) {
  const { manager, session } = start(command);
  await manager.wait(session.source);
  return shellReply(manager.snapshot(session));
}

const print = (character: string, count: number) =>
  `node -e 'process.stdout.write(${JSON.stringify(character)}.repeat(${count}))'`;

test("a shell that cannot start gives its error and no exit code", async () => {
  const { manager, session } = start("unused", {
    ...bash,
    commandArgs: () => {
      throw new Error("Shell configuration unavailable");
    },
  });

  const reply = await shellReply(manager.snapshot(session));
  expect(reply).not.toHaveProperty("result");
  expect(reply).toHaveProperty("failed", "Shell configuration unavailable");
});

test.runIf(process.platform !== "win32").each([
  ["x", LIMIT],
  ["€", 300_000],
  ["😀", 200_000],
] as const)("output of %s, repeated %i times, is complete", async (character, count) => {
  expect(await replyOf(print(character, count))).toMatchObject({
    result: { output: character.repeat(count), exit_code: 0 },
  });
});

test.runIf(process.platform !== "win32")(
  "output over the limit is a failure and never a part of the text",
  async () => {
    const reply = await replyOf(`${print("x", LIMIT + 1)}; exit 3`);
    expect(reply).not.toHaveProperty("result");
    expect("failed" in reply && reply.failed).toMatch(/\b3\b[^]*\/\S+\.log/u);
  },
);

test.runIf(process.platform !== "win32")(
  "a command that a signal ended does not look successful",
  async () => {
    expect(await replyOf("kill -TERM $$")).toMatchObject({ result: { exit_code: 143 } });
  },
);

test.runIf(process.platform !== "win32")(
  "a command that waits for an answer has no exit code until it ends",
  async () => {
    const { manager, session } = start(
      "printf 'Choose [y/N]: '; IFS= read -r answer; printf 'choice:%s' \"$answer\"",
    );
    await manager.waitForForeground(session.source, { timeoutMs: 5000, interactiveDelayMs: 40 });
    expect(await shellReply(manager.snapshot(session))).toEqual({
      result: { output: "Choose [y/N]: ", session: session.source },
    });

    await manager.write(session.source, "y");
    await manager.sendKeys(session.source, "Enter");
    await manager.wait(session.source);

    const reply = await shellReply(manager.snapshot(session));
    expect(reply).toMatchObject({ result: { exit_code: 0, session: session.source } });
    expect("result" in reply && reply.result.output).toContain("choice:y");
  },
);

test.runIf(process.platform !== "win32")("output with a lost part is a failure", async () => {
  const { manager, session } = start("echo visible");
  await manager.wait(session.source);
  session.outputLost = true;

  expect(await shellReply(manager.snapshot(session))).toHaveProperty("failed");
});
