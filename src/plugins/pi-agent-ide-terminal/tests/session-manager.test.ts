import { access, readFile } from "node:fs/promises";
import { afterEach, describe, expect, test } from "vitest";
import { loadImage } from "@napi-rs/canvas";

import { renderTerminalScreen } from "#src/plugins/pi-agent-ide-terminal/src/screen-image.ts";
import {
  compactFinishedScreens,
  encodeTerminalKeys,
  TerminalSessionManager,
} from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";

const managers: TerminalSessionManager[] = [];

afterEach(async () => {
  await Promise.all(
    managers.splice(0).map(async (manager) => {
      await Promise.all(manager.list().map((session) => manager.delete(session.source)));
      await manager.dispose();
    }),
  );
});

test("encodes named modifier chords and Unix caret controls", () => {
  expect(encodeTerminalKeys("Ctrl+C ^U Ctrl+Left Ctrl+Shift+Left Alt+Backspace")).toBe(
    "\u0003\u0015\u001b[1;5D\u001b[1;6D\u001b\u007f",
  );
});
describe.runIf(process.platform !== "win32")("terminal session manager", () => {
  test("keeps the output and styled viewport of old and new finished sessions without scrollback", async () => {
    const manager = createManager();
    compactFinishedScreens(manager);
    const sessions = [];
    for (const label of ["older", "newer"]) {
      const session = manager.start({
        command: `seq 1 200; printf '\\033[31m${label}\\033[0m'`,
        background: false,
        cwd: process.cwd(),
        shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
        cols: 40,
        rows: 5,
      });
      await manager.wait(session.source);
      await session.screenReady;
      sessions.push({ session, label });
    }

    for (const { session, label } of sessions) {
      expect(manager.snapshot(session).output).toContain("1\r\n2\r\n");
      expect(manager.snapshot(session).output).toContain(label);
      const lines = await manager.screenLines(session.source);
      expect(lines.at(-1)).toBe(label);
      const buffer = session.screen.buffer.active;
      expect(buffer.length).toBe(session.rows);
      expect(buffer.cursorY).toBe(session.rows - 1);
      expect(buffer.cursorX).toBe(label.length);
      expect(
        buffer
          .getLine(buffer.baseY + buffer.cursorY)
          ?.getCell(0)
          ?.getFgColor(),
      ).toBe(1);
    }
  });

  test("compacts sessions retained by a manager attached after completion and those finishing later", async () => {
    const manager = createManager();
    const start = (command: string) =>
      manager.start({
        command,
        background: true,
        cwd: process.cwd(),
        shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
        cols: 40,
        rows: 5,
      });
    const old = start("seq 1 200; printf OLD");
    await manager.wait(old.source);
    await old.screenReady;
    expect(old.screen.buffer.normal.length).toBeGreaterThan(old.rows);
    const live = start("seq 1 200; IFS= read -r answer; printf LIVE");
    const unsubscribe = compactFinishedScreens(manager);
    await old.screenReady;
    expect(old.screen.buffer.normal.length).toBe(old.rows);
    expect((await manager.screenLines(old.source)).at(-1)).toBe("OLD");
    await manager.write(live.source, "\n");
    await manager.wait(live.source);
    await live.screenReady;
    expect(live.screen.buffer.normal.length).toBe(live.rows);
    expect((await manager.screenLines(live.source)).at(-1)).toBe("LIVE");
    expect(manager.snapshot(old).output).toContain("1\r\n2\r\n");
    expect(manager.snapshot(live).output).toContain("1\r\n2\r\n");
    unsubscribe();
  });
  test("compacts the normal scrollback when a finished session is on the alternate screen", async () => {
    const manager = createManager();
    compactFinishedScreens(manager);
    const session = manager.start({
      command: "seq 1 200; printf '\\033[?1049h\\033[Halternate'",
      background: false,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
      cols: 40,
      rows: 5,
    });
    await manager.wait(session.source);
    await session.screenReady;

    expect(session.screen.buffer.active.type).toBe("alternate");
    expect(session.screen.buffer.normal.length).toBe(session.rows);
    expect((await manager.screenLines(session.source))[0]).toBe("alternate");
    expect(manager.snapshot(session).output).toContain("1\r\n2\r\n");
  });
  test("runs a real command and keeps its final session state", async () => {
    const manager = createManager();
    const session = manager.start({
      command: "printf 'terminal-ok'",
      background: false,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });

    await manager.wait(session.source);
    expect(manager.snapshot(session)).toMatchObject({
      source: session.source,
      status: "completed",
      exitCode: 0,
      output: "terminal-ok",
    });
  });

  test("preserves complete output in a real log until the session is deleted", async () => {
    const manager = createManager();
    const session = manager.start({
      command: 'node -e \'process.stdout.write("x".repeat(1100000) + "THE-END")\'',
      background: false,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });

    await manager.wait(session.source);
    const snapshot = manager.snapshot(session);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.output).toHaveLength(1_000_000);
    expect(await readFile(snapshot.fullOutputPath, "utf8")).toHaveLength(1_100_007);
    expect(await readFile(snapshot.fullOutputPath, "utf8")).toMatch(/THE-END$/u);

    await manager.delete(session.source);
    await expect(access(snapshot.fullOutputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("drains the last lines before publishing completion despite a stalled PTY reader", async () => {
    const manager = createManager();
    const lineCount = 20_000;
    const expected = Array.from({ length: lineCount }, (_, index) => `line ${index + 1}\r\n`).join(
      "",
    );
    const session = manager.start({
      command: `stty -echo; seq -f 'line %g' ${lineCount - 100}; IFS= read -r _; seq -f 'line %g' ${lineCount - 99} ${lineCount}`,
      background: true,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });
    const prefix = `line ${lineCount - 100}\r\n`;
    const beforeTail = new Promise<void>((resolve) => {
      const unsubscribe = manager.onDidChange(() => {
        if (!session.output.endsWith(prefix)) return;
        unsubscribe();
        session.process?.pause();
        resolve();
      });
    });
    const atCompletion = new Promise<string>((resolve) => {
      manager.onDidComplete((completed) => resolve(completed.output));
    });
    await beforeTail;
    await manager.write(session.source, "\n");
    await manager.wait(session.source);
    const output = await atCompletion;
    expect(output).toHaveLength(expected.length);
    expect(output).toBe(expected);
    expect(await readFile(session.fullOutputPath, "utf8")).toBe(expected);
  });

  test("classifies a command timeout exit", async () => {
    const manager = createManager();
    const session = manager.start({
      command: "timeout 0.05 sleep 5",
      background: true,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });

    await manager.wait(session.source);

    expect(manager.snapshot(session)).toMatchObject({
      status: "failed",
      exitCode: 124,
      completionReason: "timeout",
    });
  });

  test("returns a timed out wait as a live background session", async () => {
    const manager = createManager();
    const session = manager.start({
      command: "sleep 30",
      background: false,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });

    const outcome = await manager.waitForForeground(session.source, { timeoutMs: 30 });

    expect(outcome.reason).toBe("timeout");
    expect(manager.snapshot(session)).toMatchObject({
      status: "running",
      background: true,
      waitReason: "timeout",
    });
  });

  test("does not mistake a silent command for an interactive wait", async () => {
    const manager = createManager();
    const session = manager.start({
      command: "sleep 0.08; printf done",
      background: false,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });

    const outcome = await manager.waitForForeground(session.source, {
      timeoutMs: 1_000,
      interactiveDelayMs: 20,
    });

    expect(outcome.reason).toBeUndefined();
    expect(manager.snapshot(session)).toMatchObject({ status: "completed", background: false });
  });

  test("keeps a foreground process alive when its wait is aborted", async () => {
    const manager = createManager();
    const controller = new AbortController();
    let completions = 0;
    manager.onDidComplete(() => {
      completions += 1;
    });
    const session = manager.start({
      command: "IFS= read -r answer; printf 'received:%s' \"$answer\"",
      background: false,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });
    const waiting = manager.waitForForeground(session.source, {
      signal: controller.signal,
      timeoutMs: 30_000,
    });
    controller.abort();

    const outcome = await waiting;
    expect(outcome.reason).toBe("aborted");
    expect(manager.snapshot(session)).toMatchObject({ status: "running", background: true });
    expect(manager.snapshot(session)).not.toHaveProperty("waitReason");
    await manager.write(session.source, "hello");
    await manager.sendKeys(session.source, "Enter");
    await manager.wait(session.source);
    expect(manager.snapshot(session).output).toContain("received:hello");
    expect(completions).toBe(1);
  });

  test("recognizes a stable interactive prompt before the wait timeout", async () => {
    const manager = createManager();
    const session = manager.start({
      command: "printf 'Choose [y/N]: '; IFS= read -r answer; printf 'choice:%s' \"$answer\"",
      background: false,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });

    const outcome = await manager.waitForForeground(session.source, {
      timeoutMs: 30_000,
      interactiveDelayMs: 40,
    });

    expect(outcome.reason).toBe("interactive");
    expect(manager.snapshot(session)).toMatchObject({ status: "running", background: true });
    await manager.write(session.source, "y");
    await manager.sendKeys(session.source, "Enter");
    await manager.wait(session.source);
    expect(manager.snapshot(session).output).toContain("choice:y");
  });
  test("sends text and named keys to an interactive command", async () => {
    const manager = createManager();
    const session = manager.start({
      command: "IFS= read -r answer; printf 'received:%s' \"$answer\"",
      background: true,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });

    await manager.write(session.source, "hello");
    await manager.sendKeys(session.source, "Enter");
    await manager.wait(session.source);

    expect(manager.snapshot(session).output).toContain("received:hello");
  });

  test("centers action previews on the current cursor", async () => {
    const manager = createManager();
    const session = manager.start({
      command: "sleep 30",
      background: true,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });
    const previousEnd = session.outputStart + session.output.length;
    const before = manager.screenRows(session);

    await manager.write(session.source, "cursor text");
    await manager.waitForOutputAfter(session, previousEnd);

    const preview = manager.screenChangeWindow(session, before, 6).join("\n");
    expect(preview).toContain("cursor text");
    expect(preview).toContain("▌");
  });
  test("renders the virtual terminal screen as a PNG", async () => {
    const manager = createManager();
    const session = manager.start({
      command: "printf '\\033[2J\\033[Hscreen-ok'",
      background: false,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });
    await manager.wait(session.source);

    const image = Buffer.from(await renderTerminalScreen(manager, session.source), "base64");
    expect(image.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(await manager.screenLines(session.source)).toContain("screen-ok");
    const full = await loadImage(image);
    const scaled = await loadImage(
      Buffer.from(await renderTerminalScreen(manager, session.source, undefined, 0.5), "base64"),
    );
    expect(scaled.width).toBe(Math.round(full.width * 0.5));
    expect(scaled.height).toBe(Math.round(full.height * 0.5));
  });

  test("deletes one process without affecting another", async () => {
    const manager = createManager();
    const shell = resolveShellProfile("linux", { SHELL: "/bin/bash" });
    const first = manager.start({
      command: "sleep 30",
      background: true,
      cwd: process.cwd(),
      shell,
    });
    const second = manager.start({
      command: "sleep 0.1; printf alive",
      background: true,
      cwd: process.cwd(),
      shell,
    });

    await manager.delete(first.source);
    await manager.wait(second.source);

    expect(manager.get(first.source)).toBeUndefined();
    expect(manager.snapshot(second)).toMatchObject({ status: "completed", output: "alive" });
  });
});

describe.runIf(process.platform !== "win32")("terminal session names", () => {
  const shell = resolveShellProfile("linux", { SHELL: "/bin/bash" });
  const start = (manager: TerminalSessionManager, name?: string) =>
    manager.start({
      command: "sleep 5",
      ...(name === undefined ? {} : { name }),
      background: true,
      cwd: process.cwd(),
      shell,
    });

  test("a named session answers only to its name", () => {
    const manager = createManager();
    const session = start(manager, "dev-server");

    expect(session.source).toBe("shell:dev-server");
    expect(manager.get("shell:dev-server")).toBe(session);
    expect(manager.get(`shell:${session.id}`)).toBeUndefined();
  });

  test("a taken or invalid name leaves the session on a generated address", () => {
    const manager = createManager();
    start(manager, "dev-server");

    for (const name of ["dev-server", "has space", "abcdef123456", ""]) {
      expect(manager.nameProblem(name)).toBeDefined();
      const session = start(manager, name);
      expect(session.name).toBeUndefined();
      expect(session.source).toBe(`shell:${session.id}`);
    }
  });

  test("renaming moves the address and frees the old name", () => {
    const manager = createManager();
    const unnamed = start(manager);
    const generated = unnamed.source;

    manager.rename(generated, "api");
    expect(manager.get("shell:api")).toBe(unnamed);
    expect(manager.get(generated)).toBeUndefined();

    manager.rename("shell:api", "web");
    expect(manager.get("shell:api")).toBeUndefined();
    expect(start(manager, "api").source).toBe("shell:api");
  });

  test("renaming to a used or invalid name changes nothing", () => {
    const manager = createManager();
    const first = start(manager, "one");
    start(manager, "two");

    expect(() => manager.rename("shell:one", "two")).toThrow(Error);
    expect(() => manager.rename("shell:one", "bad name")).toThrow(Error);
    expect(first.source).toBe("shell:one");
    expect(manager.get("shell:one")).toBe(first);
  });

  test("deleting a named session frees its name", async () => {
    const manager = createManager();
    await manager.delete(start(manager, "worker").source);

    expect(manager.get("shell:worker")).toBeUndefined();
    expect(start(manager, "worker").source).toBe("shell:worker");
  });

  test("lists the sessions of one Pi session and sessions without a known owner", () => {
    const manager = createManager();
    const own = start(manager, "own");
    const other = start(manager, "other");
    start(manager, "unknown");
    own.origin = { toolCallId: "a", parentToolCallId: "a", sessionId: "current" };
    other.origin = { toolCallId: "b", parentToolCallId: "b", sessionId: "previous" };

    expect(manager.listOwnedBy("current").map((snapshot) => snapshot.source)).toEqual(
      expect.arrayContaining(["shell:own", "shell:unknown"]),
    );
    expect(manager.listOwnedBy("current").map((snapshot) => snapshot.source)).not.toContain(
      "shell:other",
    );
  });
});

function createManager(): TerminalSessionManager {
  const manager = new TerminalSessionManager();
  managers.push(manager);
  return manager;
}
