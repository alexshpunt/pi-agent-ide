import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { SshBackendRegistry } from "#src/backend/registry.ts";
import { BRIDGE_LIMITS } from "#src/plugins/pi-agent-ide-terminal/src/bridge/protocol.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import {
  BridgeHarness,
  must,
  sleep,
} from "#src/plugins/pi-agent-ide-terminal/tests/support/bridge-harness.ts";
import {
  checkPages,
  lf,
  REPLACEMENT,
} from "#src/plugins/pi-agent-ide-terminal/tests/support/page-checks.ts";
import {
  numberedText,
  unicodeText,
} from "#src/plugins/pi-agent-ide-terminal/tests/support/text-lines.ts";
import {
  selectedDirections,
  startTargetFixture,
  type SshTargetFixture,
} from "#integration/support/ssh-target-fixture.ts";

/**
 * The terminal bridge against real remote shells: Bash over SSH to a Linux sshd, and Windows
 * PowerShell over SSH (the profile that `remote_powershell` uses) to a Windows host. The bridge
 * runs against a real session manager and a real socket; the remote side is a real sshd and a real
 * PTY. The output is synthetic text uploaded to the target and printed there.
 *
 * Directions come from PI_SSH_COVERAGE_DIRECTIONS (see ssh-target-fixture.ts). A Windows host
 * that this machine cannot start a server for is named by PI_SSH_COVERAGE_WINDOWS_HOST.
 */

interface Dialect {
  readonly family: "posix" | "powershell";
  readonly shellName: string;
  /** A command that prints `tick-N` ten times a second for a minute. */
  readonly ticker: string;
  /** Reads one line, prints `got:<line>`, then waits. */
  readonly greeter: string;
  readonly sleeper: string;
  /** Prints a file of the target's workspace. */
  cat(file: string): string;
  /** A shell that stays open and reads lines. */
  readonly interactive: string;
  /** A line that prints `ran-42`, computed by the shell. */
  readonly sum: string;
  readonly unicodeLines: number;
  readonly largeLines: number;
}

const BASH: Dialect = {
  family: "posix",
  shellName: "Bash over SSH",
  ticker: "for i in $(seq 1 600); do echo tick-$i; sleep 0.1; done",
  greeter: "IFS= read -r line; echo got:$line; sleep 60",
  sleeper: "echo started; sleep 60",
  cat: (file) => `cat '${file}'`,
  interactive: "bash --noprofile --norc -i",
  sum: "echo ran-$((6*7))",
  unicodeLines: 4000,
  largeLines: 40_000,
};

const POWERSHELL: Dialect = {
  family: "powershell",
  shellName: "Windows PowerShell over SSH",
  ticker: '1..600 | ForEach-Object { "tick-$_"; Start-Sleep -Milliseconds 100 }',
  greeter: '$line = Read-Host; "got:$line"; Start-Sleep -Seconds 60',
  sleeper: '"started"; Start-Sleep -Seconds 60',
  cat: (file) =>
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Host -NoNewline (Get-Content -Raw -Encoding UTF8 '${file}')`,
  interactive: "powershell -NoLogo -NoProfile",
  sum: "'ran-' + (6*7)",
  unicodeLines: 300,
  largeLines: 6000,
};

describe.each(selectedDirections())("terminal bridge over SSH, %s", (direction) => {
  const windows = direction.endsWith(">windows");
  const dialect = windows ? POWERSHELL : BASH;
  let fixture: SshTargetFixture;
  let stopFixture: (() => Promise<void>) | undefined;
  let registry: SshBackendRegistry;
  let harness: BridgeHarness | undefined;
  const manager = new TerminalSessionManager();

  beforeAll(async () => {
    fixture = await startTargetFixture(windows ? "windows" : "linux");
    stopFixture = () => fixture.stop();
    registry = new SshBackendRegistry([fixture.target]);
    await fixture.put("unicode.txt", unicodeText(dialect.unicodeLines));
    await fixture.put("large.txt", numberedText(dialect.largeLines));
  }, 240_000);

  afterAll(async () => {
    await manager.dispose();
    await stopFixture?.();
  }, 120_000);

  /** A bridge on a new socket sharing the suite's manager; earlier terminals are in its snapshot. */
  async function open(): Promise<BridgeHarness> {
    harness = await BridgeHarness.start({ manager });
    harness.timeoutMs = windows ? 60_000 : 20_000;
    await harness.ready();
    return harness;
  }

  async function startRemote(command: string) {
    const remote = registry.resolve(`ssh://${fixture.target.id}${fixture.workspace}`);
    if (remote === undefined) throw new Error("Missing fixture target");
    return await manager.startRemote({ command, background: true, remote });
  }

  const tailHas = (h: BridgeHarness, id: string, text: string) =>
    h.hasItem(id, (item) => item.tail.some((line) => line.includes(text)));

  async function finish(h: BridgeHarness, id: string) {
    await h.ask("stop", { id }, 60_000);
  }

  async function close() {
    await harness?.close();
    harness = undefined;
  }

  test("items carry the shell family, the remote cwd and the display name", async () => {
    const h = await open();
    try {
      const session = await startRemote(dialect.sleeper);
      await h.until(() => tailHas(h, session.id, "started"), "the first output");
      expect(h.lastItem(session.id)).toMatchObject({
        family: dialect.family,
        shell: dialect.shellName,
        status: "running",
        background: true,
      });
      expect(h.lastItem(session.id).cwd.startsWith(`ssh://${fixture.target.id}`)).toBe(true);
      expect(h.lastItem(session.id).source).toBe(`shell:${session.id}`);
      await finish(h, session.id);
    } finally {
      await close();
    }
  }, 120_000);

  test("watch pushes new output contiguously; a dropped connection clears the watch and keeps the id", async () => {
    const h = await open();
    try {
      const session = await startRemote(dialect.ticker);
      await h.until(() => h.hasItem(session.id), "the item");
      const watched = await h.ask("watch", { id: session.id });
      expect(watched.ok).toBe(true);
      await h.until(() => h.outputs(session.id, 1).length >= 2, "pushed output");
      const pushes = h.outputs(session.id, 1);
      expect(pushes[0]?.from).toBe(watched.result?.at);
      for (const [index, push] of pushes.entries())
        if (index > 0) expect(push.from).toBe(pushes[index - 1]?.to);

      h.drop();
      const again = await h.reconnected(2);
      expect(again.items?.map((item) => item.id)).toContain(session.id);
      await sleep(1500);
      expect(h.outputs(session.id, 2)).toEqual([]);
      expect((await h.ask("watch", { id: session.id })).ok).toBe(true);
      await h.until(() => h.outputs(session.id, 2).length >= 1, "output after watching again");
      await finish(h, session.id);
    } finally {
      await close();
    }
  }, 180_000);

  test("a line followed by a carriage return reaches the remote program, with Unicode intact", async () => {
    const h = await open();
    try {
      const session = await startRemote(dialect.greeter);
      await h.until(() => h.hasItem(session.id), "the item");
      await sleep(windows ? 3000 : 500);
      expect((await h.ask("input", { id: session.id, data: "synthetic text é日本\r" })).ok).toBe(
        true,
      );
      await h.until(() => tailHas(h, session.id, "got:synthetic text"), "the answer");
      expect(await h.ask("input", { id: session.id, data: "" })).toMatchObject({
        ok: false,
        error: { code: "bad-request" },
      });
      await finish(h, session.id);
    } finally {
      await close();
    }
  }, 120_000);

  test("an interactive shell runs a line that is sent with a carriage return, and exits on request", async () => {
    const h = await open();
    try {
      const session = await startRemote(dialect.interactive);
      await h.until(() => h.hasItem(session.id), "the item");
      await h.untilAsync(
        async () => ((await h.ask("read", { id: session.id })).result?.size ?? 0) > 0,
        "the shell's prompt",
        windows ? 60_000 : 20_000,
      );
      expect((await h.ask("input", { id: session.id, data: `${dialect.sum}\r` })).ok).toBe(true);
      await h.until(() => tailHas(h, session.id, "ran-42"), "the result of the line");
      expect((await h.ask("input", { id: session.id, data: "exit\r" })).ok).toBe(true);
      await h.until(
        () => h.hasItem(session.id, (item) => item.status === "completed"),
        "the shell to exit",
      );
    } finally {
      await close();
    }
  }, 180_000);

  test("interrupt ends a running remote command", async () => {
    const h = await open();
    try {
      const session = await startRemote(dialect.sleeper);
      await h.until(() => tailHas(h, session.id, "started"), "the first output");
      expect((await h.ask("key", { id: session.id, key: "interrupt" })).ok).toBe(true);
      await h.until(
        () => h.hasItem(session.id, (item) => item.status !== "running"),
        "the command to end",
        windows ? 60_000 : 20_000,
      );
      expect(await h.ask("input", { id: session.id, data: "x" })).toMatchObject({
        ok: false,
        error: { code: "not-running" },
      });
    } finally {
      await close();
    }
  }, 180_000);

  test.runIf(!windows)(
    "eof ends a remote program that reads to the end of its input",
    async () => {
      const h = await open();
      try {
        const session = await startRemote("cat; echo after-eof");
        await h.until(() => h.hasItem(session.id), "the item");
        await h.ask("input", { id: session.id, data: "first-line\r" });
        await h.until(() => tailHas(h, session.id, "first-line"), "the echoed line");
        expect((await h.ask("key", { id: session.id, key: "eof" })).ok).toBe(true);
        await h.until(() => tailHas(h, session.id, "after-eof"), "the program to finish");
      } finally {
        await close();
      }
    },
    60_000,
  );

  test("stop is idempotent and keeps the item, its log and its exit status; input is then refused", async () => {
    const h = await open();
    try {
      const session = await startRemote(dialect.sleeper);
      await h.until(() => tailHas(h, session.id, "started"), "the first output");
      const first = h.send("stop", { id: session.id });
      const second = h.send("stop", { id: session.id });
      const replies = await Promise.all([h.response(first, 60_000), h.response(second, 60_000)]);
      for (const reply of replies) {
        expect(reply.ok).toBe(true);
        expect(reply.result?.status).toBe("stopped");
      }
      await h.until(
        () => h.hasItem(session.id, (item) => item.status === "stopped"),
        "the stopped item",
      );
      expect(h.pushes("removed").filter((r) => r.id === session.id)).toEqual([]);
      expect((await h.ask("stop", { id: session.id })).result?.status).toBe("stopped");
      const read = await h.ask("read", { id: session.id });
      expect(read.result?.text).toContain("started");
      expect(read.result?.ended).toBe(true);
      for (const op of [
        ["input", { data: "x" }],
        ["key", { key: "interrupt" }],
      ] as const)
        expect(await h.ask(op[0], { id: session.id, ...op[1] })).toMatchObject({
          ok: false,
          error: { code: "not-running" },
        });
    } finally {
      await close();
    }
  }, 180_000);

  test("Unicode output from the target pages byte-exactly and never splits a code point", async () => {
    const h = await open();
    try {
      const session = await startRemote(dialect.cat("unicode.txt"));
      await manager.wait(session.source);
      await h.until(() => h.hasItem(session.id, (item) => item.status !== "running"), "the end");
      const log = await readFile(session.fullOutputPath);
      const text = log.toString("utf8");
      expect(text).not.toContain(REPLACEMENT);
      expect(text).toContain("日本語のテキストと漢字");
      expect(text).toContain("Привет, мир");
      if (!windows) {
        expect(lf(text)).toBe(unicodeText(dialect.unicodeLines));
        expect(log.length).toBeGreaterThan(3 * BRIDGE_LIMITS.maxPageBytes);
      }
      for (const limit of [999, 4097, 65_536, 1_000_000]) {
        const all = await h.readAll(session.id, limit);
        checkPages(all.pages, log, limit);
        expect(Buffer.from(all.text).equals(log), `limit ${limit}`).toBe(true);
      }
    } finally {
      await close();
    }
  }, 240_000);

  test("megabytes of remote output page back to the exact bytes in clamped pages", async () => {
    const h = await open();
    try {
      const session = await startRemote(dialect.cat("large.txt"));
      const watched = await h.ask("watch", { id: session.id });
      expect(watched.ok).toBe(true);
      await manager.wait(session.source);
      await h.until(() => h.hasItem(session.id, (item) => item.status !== "running"), "the end");
      const log = await readFile(session.fullOutputPath);
      if (!windows) expect(lf(log.toString("utf8"))).toBe(numberedText(dialect.largeLines));
      else
        expect(log.toString("utf8")).toContain(
          `N${String(dialect.largeLines - 1).padStart(8, "0")}`,
        );
      expect(h.lastItem(session.id).size).toBe(log.length);
      const all = await h.readAll(session.id, 10_000_000);
      checkPages(all.pages, log, 10_000_000);
      expect(Buffer.from(all.text).equals(log)).toBe(true);
      await h.untilAsync(
        async () => h.outputs(session.id).at(-1)?.to === log.length,
        "the watcher to reach the end of the log",
        60_000,
      );
      const pushes = h.outputs(session.id);
      for (const [index, push] of pushes.entries()) {
        expect(Buffer.byteLength(must(push.text, "text"))).toBeLessThanOrEqual(
          BRIDGE_LIMITS.maxPageBytes,
        );
        if (index > 0 && push.gap !== true) expect(push.from).toBe(pushes[index - 1]?.to);
      }
    } finally {
      await close();
    }
  }, 300_000);
});
