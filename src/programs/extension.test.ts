import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { withSearchPrograms } from "#src/plugins/pi-agent-ide-terminal/src/search-programs.ts";
import { type PlatformLock, PROGRAMS } from "./catalog.ts";
import { createProgramsExtension } from "./extension.ts";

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

/** Starts a session of Pi, and returns its notices when nothing more comes. */
async function start({ sha256 = SHA256, hasUI = true, env = {} } = {}) {
  type Handler = (event: unknown, context: unknown) => void;
  const handlers = new Map<string, Handler>();
  const notify = vi.fn();
  await createProgramsExtension({
    root,
    lock: lockWith(sha256),
    env: { PATH: machine, ...env },
  })({
    events: { on: () => () => {}, emit: () => {} },
    on: (event: string, handler: Handler) => handlers.set(event, handler),
  } as never);
  handlers.get("session_start")?.({}, { hasUI, ui: { notify, setStatus: vi.fn() } });
  return { notify };
}

/** The folders of programs. A failed attempt also leaves its report and its downloads. */
const installed = async () =>
  (await readdir(root).catch(() => [])).filter((name) => name.startsWith("jq-"));

describe.skipIf(process.platform === "win32")("the programs extension", () => {
  it("installs only what the machine lacks, behind the programs of the person", async () => {
    const { notify } = await start();

    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledOnce();
    });
    expect(await installed()).toHaveLength(1);
    const folders = withSearchPrograms({ PATH: machine }).PATH?.split(path.delimiter) ?? [];
    const own = folders.findIndex((entry) => entry.startsWith(root));
    expect(own).toBeGreaterThan(folders.indexOf(machine));
    expect(await readdir(folders[own] ?? "")).toEqual(["jq"]);
  });

  it.each([
    ["without a person who can see it", { hasUI: false }],
    ["when Pi must stay offline", { env: { PI_OFFLINE: "1" } }],
  ])("installs nothing %s", async (_, options) => {
    const { notify } = await start(options);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await installed()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not try again at each start after a failure", async () => {
    const first = await start({ sha256: "0" });
    await vi.waitFor(() => {
      expect(first.notify).toHaveBeenCalledWith(expect.anything(), "warning");
    });

    const second = await start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(second.notify).not.toHaveBeenCalled();
    expect(await installed()).toEqual([]);
  });
});
