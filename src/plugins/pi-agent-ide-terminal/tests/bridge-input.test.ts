import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  BridgeHarness,
  sleep,
} from "#src/plugins/pi-agent-ide-terminal/tests/support/bridge-harness.ts";
import { BRIDGE_LIMITS } from "#src/plugins/pi-agent-ide-terminal/src/bridge/protocol.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import type { ShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

/**
 * Input and keys through the bridge.
 *
 * What a Send in the GUI popup does: it sends the typed line followed by `\r`, which is what the
 * Enter key writes to a terminal. Every terminal here has a PTY (node-pty locally, the SSH
 * channel's PTY for remote shells), whose line discipline turns that carriage return into the end
 * of the line. The popup never sends `\n` and never relies on the shell to add a newline.
 */

const bash = () => resolveShellProfile("linux", { SHELL: "/bin/bash" });
const hasPwsh = spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-Command", "1"]).status === 0;

/** A local PowerShell on Linux: the same family and arguments the Windows profile uses. */
const pwshProfile: ShellProfile = {
  executable: "pwsh",
  displayName: "PowerShell",
  family: "powershell",
  commandArgs: (command) => ["-NoLogo", "-NoProfile", "-Command", command],
};

let harness: BridgeHarness;

beforeEach(async () => {
  harness = await BridgeHarness.start();
  await harness.ready();
});

afterEach(async () => {
  await harness.close();
});

function start(command: string, shell: ShellProfile = bash()) {
  return harness.manager.start({ command, background: true, cwd: process.cwd(), shell });
}

const tailHas = (id: string, text: string) =>
  harness.hasItem(id, (item) => item.tail.some((line) => line.includes(text)));

/** The last display line ends in a Bash prompt character (root's prompt is #). */
const atPrompt = (id: string) =>
  harness.lastItemOrUndefined(id)?.tail.at(-1)?.match(/[#$]$/u) != null;

/**
 * Start PowerShell on Linux. It asks the terminal for the cursor position at startup and waits for
 * the answer; the manager answers such queries on Windows only, so the test answers them the same
 * way from the virtual screen.
 */
function startPowershell(command: string, shell: ShellProfile) {
  const session = start(command, shell);
  session.screen.onData((reply) => session.process?.write(reply));
  return session;
}

async function output(id: string): Promise<string> {
  const read = await harness.ask("read", { id, limit: BRIDGE_LIMITS.maxPageBytes });
  return read.result?.text ?? "";
}

describe.runIf(process.platform !== "win32")("terminal bridge: input", () => {
  test("input needs a non-empty string within 16 KiB, and the largest allowed input arrives whole", async () => {
    const session = start("stty -icanon -echo; head -c 16384 | wc -c; sleep 30");
    await harness.until(() => harness.hasItem(session.id), "the item");
    for (const data of [undefined, "", 5, null, {}, []]) {
      expect(await harness.ask("input", { id: session.id, data })).toMatchObject({
        ok: false,
        error: { code: "bad-request" },
      });
    }
    const tooLarge = await harness.ask("input", {
      id: session.id,
      data: "a".repeat(BRIDGE_LIMITS.maxInput + 1),
    });
    expect(tooLarge).toMatchObject({ ok: false, error: { code: "too-large" } });
    // The refused input never reached the terminal: the full 16 KiB is still what it waits for.
    await sleep(200);
    expect(tailHas(session.id, "16384")).toBe(false);
    const largest = await harness.ask("input", {
      id: session.id,
      data: "a".repeat(BRIDGE_LIMITS.maxInput),
    });
    expect(largest.ok).toBe(true);
    await harness.until(() => tailHas(session.id, "16384"), "the byte count of the 16 KiB input");
    await harness.ask("stop", { id: session.id });
  }, 30_000);

  test("multi-byte input arrives intact", async () => {
    const session = start("IFS= read -r line; echo got:$line; sleep 30");
    await harness.until(() => harness.hasItem(session.id), "the item");
    expect((await harness.ask("input", { id: session.id, data: "日本語😀éй\r" })).ok).toBe(true);
    await harness.until(() => tailHas(session.id, "got:日本語😀éй"), "the echoed answer");
    await harness.ask("stop", { id: session.id });
  });

  test("a line followed by a carriage return runs in an interactive shell; without it, nothing runs", async () => {
    const session = start("bash --noprofile --norc -i");
    await harness.until(() => harness.hasItem(session.id), "the item");
    await harness.until(() => atPrompt(session.id), "the shell's prompt");

    // The sum is computed by the shell, so its result appears only if the line was executed.
    expect((await harness.ask("input", { id: session.id, data: "echo never-$((20+22))" })).ok).toBe(
      true,
    );
    await sleep(400);
    expect(await output(session.id)).not.toContain("never-42");
    expect((await harness.ask("input", { id: session.id, data: "\r" })).ok).toBe(true);
    await harness.until(() => tailHas(session.id, "never-42"), "the line to run after Enter");

    expect((await harness.ask("input", { id: session.id, data: "echo ran-$((6*7))\r" })).ok).toBe(
      true,
    );
    await harness.until(
      () => tailHas(session.id, "ran-42"),
      "the typed line followed by CR to run",
    );

    expect((await harness.ask("input", { id: session.id, data: "exit\r" })).ok).toBe(true);
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.status === "completed"),
      "the shell to exit",
    );
    expect(harness.lastItem(session.id)).toMatchObject({ exitCode: 0, family: "posix" });
  }, 30_000);
});

describe.runIf(process.platform !== "win32")("terminal bridge: keys", () => {
  test("interrupt ends a running command, and in an interactive shell only that command", async () => {
    const session = start("bash --noprofile --norc -i");
    await harness.until(() => atPrompt(session.id), "the shell's prompt");
    await harness.ask("input", { id: session.id, data: "sleep 30; echo skipped-$((1+1))\r" });
    await sleep(500);
    expect((await harness.ask("key", { id: session.id, key: "interrupt" })).ok).toBe(true);
    await sleep(300);
    // The shell is alive and takes the next line.
    expect(harness.manager.getById(session.id)?.status).toBe("running");
    await harness.ask("input", { id: session.id, data: "echo alive-$((2*3))\r" });
    await harness.until(() => tailHas(session.id, "alive-6"), "the shell to answer");
    expect(await output(session.id)).not.toContain("skipped-2");
    await harness.ask("input", { id: session.id, data: "exit\r" });
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.status === "completed"),
      "the shell to exit",
    );
  }, 30_000);

  test("interrupt ends a command that has no shell around it, reported as a signal", async () => {
    const session = start("sleep 30");
    await harness.until(() => harness.hasItem(session.id), "the item");
    await sleep(200);
    expect((await harness.ask("key", { id: session.id, key: "interrupt" })).ok).toBe(true);
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.status !== "running"),
      "the end",
    );
    const item = harness.lastItem(session.id);
    // node-pty on Linux reports a command ended by Ctrl+C as completed with signal 2.
    expect(item.signal === 2 || item.exitCode === 130).toBe(true);
  });

  test("eof ends a program that reads its input to the end, and is refused afterwards", async () => {
    const session = start("cat; echo after-eof");
    await harness.until(() => harness.hasItem(session.id), "the item");
    await harness.ask("input", { id: session.id, data: "first-line\r" });
    await harness.until(() => tailHas(session.id, "first-line"), "the echoed line");
    expect((await harness.ask("key", { id: session.id, key: "eof" })).ok).toBe(true);
    await harness.until(() => tailHas(session.id, "after-eof"), "the program to finish");
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.status === "completed"),
      "completion",
    );
    expect(await harness.ask("key", { id: session.id, key: "eof" })).toMatchObject({
      ok: false,
      error: { code: "not-running" },
    });
  });

  test("only interrupt and eof are keys", async () => {
    const session = start("sleep 30");
    await harness.until(() => harness.hasItem(session.id), "the item");
    for (const key of ["enter", "Ctrl+C", "escape", "", 3, null, undefined, "constructor"]) {
      expect(await harness.ask("key", { id: session.id, key })).toMatchObject({
        ok: false,
        error: { code: "bad-request" },
      });
    }
    await harness.ask("stop", { id: session.id });
  });
});

describe.runIf(process.platform !== "win32" && hasPwsh)("terminal bridge: local PowerShell", () => {
  test("the item carries the powershell family and a typed line followed by CR is read by PowerShell", async () => {
    const session = startPowershell(
      '$line = Read-Host; "got:$line"; Start-Sleep -Seconds 30',
      pwshProfile,
    );
    await harness.until(() => harness.hasItem(session.id), "the item");
    expect(harness.lastItem(session.id)).toMatchObject({
      family: "powershell",
      shell: "PowerShell",
    });
    expect((await harness.ask("input", { id: session.id, data: "synthetic text\r" })).ok).toBe(
      true,
    );
    await harness.until(() => tailHas(session.id, "got:synthetic text"), "the answer");
    expect((await harness.ask("key", { id: session.id, key: "interrupt" })).ok).toBe(true);
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.status !== "running"),
      "the end",
    );
  }, 60_000);

  test("an interactive PowerShell runs a line sent with CR, and stop ends it keeping its log", async () => {
    const interactive: ShellProfile = {
      ...pwshProfile,
      commandArgs: () => ["-NoLogo", "-NoProfile"],
    };
    const session = startPowershell("interactive", interactive);
    await harness.untilAsync(
      () => output(session.id).then((text) => text.includes("PS ")),
      "the prompt",
      20_000,
    );
    expect(
      (await harness.ask("input", { id: session.id, data: "'synthetic-' + (6*7)\r" })).ok,
    ).toBe(true);
    await harness.until(() => tailHas(session.id, "synthetic-42"), "the result");
    expect(await harness.ask("stop", { id: session.id })).toMatchObject({
      ok: true,
      result: { status: "stopped" },
    });
    expect(await output(session.id)).toContain("synthetic-42");
  }, 60_000);
});
