import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { HostMessage } from "agent-ide-host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentWaker } from "#src/codemode/agent-waker.ts";
import { setInstalledProgramFolders, withSearchPrograms } from "#src/terminal/search-programs.ts";
import { type PlatformLock, PROGRAMS } from "#src/programs/catalog.ts";
import { type ProgramsView, registerProgramInstaller } from "#src/programs/extension.ts";

const JQ = "#!/bin/sh\necho jq works\n";
const SHA256 = createHash("sha256").update(JQ).digest("hex");

let folder: string;
let root: string;
/** A machine that has all programs except `jq`. */
let machine: string;

beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "ide-programs-"));
  root = path.join(folder, "programs");
  machine = path.join(folder, "machine");
  await mkdir(machine);
  for (const { id, commands } of PROGRAMS)
    if (id !== "jq")
      for (const command of commands)
        await writeFile(path.join(machine, command), "#!/bin/sh\n", { mode: 0o755 });
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

function lockWith(sha256: string): PlatformLock {
  const jq = { url: `data:,${encodeURIComponent(JQ)}`, sha256 };
  const packages = { packages: [] };
  return {
    micromamba: jq,
    programs: { jq: { files: { jq } }, ffmpeg: packages, pdf: packages, python: packages },
  };
}

interface Start {
  readonly sha256?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly view?: ProgramsView;
}

/** Starts a session without a screen, and returns the messages for the agent. */
async function start({ sha256 = SHA256, env = {}, view }: Start = {}) {
  const handlers: [event: string, handler: () => unknown][] = [];
  const emit = async (event: string) => {
    for (const [name, handler] of handlers) if (name === event) await handler();
  };
  const messages: HostMessage[] = [];
  await registerProgramInstaller(
    {
      events: { on: () => () => {}, emit: () => {} },
      on: (event: string, handler: () => unknown) => handlers.push([event, handler]),
      sendMessage: (message: HostMessage) => messages.push(message),
    } as never,
    { root, lock: lockWith(sha256), env: { PATH: machine, ...env } },
    view,
  );
  void emit("session_start");
  return { messages, end: () => emit("session_shutdown") };
}

const folders = () => withSearchPrograms({ PATH: machine }).PATH?.split(path.delimiter) ?? [];

/** The folders of programs. A failed attempt also leaves its report and its downloads. */
const installed = async () =>
  (await readdir(root).catch(() => [])).filter((name) => name.startsWith("jq-"));

describe.skipIf(process.platform === "win32")("the programs extension", () => {
  it("installs only what the machine lacks, behind the programs of the person", async () => {
    const { messages } = await start();

    await vi.waitFor(() => {
      expect(messages).toHaveLength(1);
    });
    expect(messages[0]?.content).toContain("jq");
    expect(await installed()).toHaveLength(1);
    const own = folders().findIndex((entry) => entry.startsWith(root));
    expect(own).toBeGreaterThan(folders().indexOf(machine));
    expect(await readdir(folders()[own] ?? "")).toEqual(["jq"]);
  });

  it("gives the first command of a session the programs of an earlier session", async () => {
    const first = await start();
    await vi.waitFor(() => {
      expect(first.messages).toHaveLength(1);
    });
    setInstalledProgramFolders({ first: [], last: [] });

    const second = await start();
    // Nothing waits here, because the first script does not wait either.
    const jq = folders().find((entry) => entry.startsWith(root));
    expect(await readdir(jq ?? "")).toEqual(["jq"]);
    await second.end();
    expect(second.messages).toEqual([]);
  });

  it("does not wake the agent for the result", async () => {
    const { messages } = await start();
    await vi.waitFor(() => {
      expect(messages).toHaveLength(1);
    });

    const waiting = { takeMessages: () => messages, returnMessages() {} };
    const waker = new AgentWaker(waiting, vi.fn(), () => false, vi.fn());
    for (const message of messages) waker.messageCame(message);
    expect(waker.works).toBe(false);
  });

  it("shows the installation on a screen and not in a message", async () => {
    const view = { isVisible: () => true, showProgress: vi.fn(), showResult: vi.fn() };
    const { messages } = await start({ view });

    await vi.waitFor(() => {
      expect(view.showResult).toHaveBeenCalledExactlyOnceWith(expect.anything(), "info");
    });
    expect(view.showProgress).toHaveBeenCalledWith(expect.stringContaining("jq"));
    expect(view.showProgress).toHaveBeenLastCalledWith(undefined);
    expect(messages).toEqual([]);
  });

  it.each<[string, Start]>([
    [
      "when nobody would see it",
      { view: { isVisible: () => false, showProgress() {}, showResult() {} } },
    ],
    ["when it must stay offline", { env: { PI_OFFLINE: "1" } }],
  ])("installs nothing %s", async (_, options) => {
    const { messages } = await start(options);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await installed()).toEqual([]);
    expect(messages).toEqual([]);
  });

  it("does not try again at each start after a failure", async () => {
    const first = await start({ sha256: "0" });
    await vi.waitFor(() => {
      expect(first.messages).toHaveLength(1);
    });
    expect(first.messages[0]?.content).toContain("checksum");

    const second = await start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(second.messages).toEqual([]);
    expect(await installed()).toEqual([]);
  });

  it("leaves no lock when the session ends in the middle of an installation", async () => {
    const { messages, end } = await start();
    await vi.waitFor(
      async () => {
        expect(await readdir(root)).toContain(".lock");
      },
      { interval: 1 },
    );
    await end();
    expect(await readdir(root)).not.toContain(".lock");
    expect(messages.length).toBeLessThan(2);
  });
});
