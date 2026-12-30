import type {
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";

import { SshBackendRegistry } from "agent-ide-axi/backend/registry";
import type { SshTarget } from "agent-ide-axi/backend/ssh";
import {
  remoteShellProfile,
  resolveShellProfile,
} from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { registerTerminalTools } from "#src/plugins/pi-agent-ide-terminal/src/tools.ts";

const windowsTarget: SshTarget = {
  id: "win",
  host: "win-alias",
  workspace: "C:/Users/dev",
  os: "windows",
};
const linuxTarget: SshTarget = { id: "box", host: "box-alias", workspace: "/home/dev" };

const started = new Error("remote start reached");

function register(platform: NodeJS.Platform, targets: readonly SshTarget[]) {
  const tools = new Map<string, ToolDefinition>();
  const hidden = new Map<string, ToolDefinition>();
  const manager = new TerminalSessionManager();
  const startRemote = vi.spyOn(manager, "startRemote").mockRejectedValue(started);
  const start = vi.spyOn(manager, "start").mockImplementation(() => {
    throw new Error("local start reached");
  });
  registerTerminalTools(
    {
      registerTool: (definition) =>
        void (definition.exposure === "hidden" ? hidden : tools).set(
          definition.name,
          definition as ToolDefinition,
        ),
    },
    manager,
    resolveShellProfile(platform, platform === "win32" ? {} : { SHELL: "/bin/bash" }),
    { bind: vi.fn(), notifyWaitTransition: vi.fn() },
    undefined,
    new SshBackendRegistry(targets),
    undefined,
    platform,
  );
  /** Throws what a script would get. */
  const run = async (name: string, cwd: string | undefined) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`${name} is not registered`);
    const { structuredContent } = await tool.execute(
      "call",
      { command: "echo hi", ...(cwd === undefined ? {} : { cwd }) },
      undefined,
      undefined,
      { cwd: "/workspace" } as ExtensionToolContext & ExtensionContext,
    );
    const { failed } = structuredContent as { failed?: string };
    if (failed !== undefined) throw new Error(failed);
  };
  return { tools, hidden, startRemote, start, run };
}

describe("remote shell tool exposure", () => {
  test.each([
    { platform: "win32", other: "bash", targets: [] },
    { platform: "win32", other: "bash", targets: [windowsTarget] },
    { platform: "linux", other: "powershell", targets: [] },
    { platform: "linux", other: "powershell", targets: [linuxTarget] },
  ] as const)(
    "$platform withdraws Pi's built-in $other without a target for it: $targets",
    ({ platform, other, targets }) => {
      const { tools, hidden } = register(platform, targets);
      expect(tools.has(other)).toBe(false);
      expect([...hidden.keys()]).toEqual([other]);
      expect(hidden.get(other)).toMatchObject({ exposure: "hidden" });
      expect(() =>
        hidden.get(other)?.execute("call", {}, undefined, undefined, {} as ExtensionToolContext),
      ).toThrow("must never execute");
    },
  );

  test("a target of the other OS keeps both shells", () => {
    expect(register("linux", [windowsTarget]).hidden.size).toBe(0);
    expect(register("win32", [linuxTarget]).hidden.size).toBe(0);
  });

  test("a Linux host without Windows targets has only bash", () => {
    expect([...register("linux", [linuxTarget]).tools.keys()]).toEqual(["bash"]);
  });

  test("a Linux host with a Windows target adds powershell", () => {
    const { tools } = register("linux", [linuxTarget, windowsTarget]);
    expect([...tools.keys()]).toEqual(["bash", "powershell"]);
    const remote = tools.get("powershell");
    expect(remote?.parameters).toMatchObject({ required: ["command", "cwd"] });
    expect(tools.get("bash")?.parameters).toMatchObject({ required: ["command"] });
  });

  test("a Windows host without Linux targets has only powershell", () => {
    expect([...register("win32", [windowsTarget]).tools.keys()]).toEqual(["powershell"]);
  });

  test("a Windows host with a Linux target adds bash", () => {
    const { tools } = register("win32", [windowsTarget, linuxTarget]);
    expect([...tools.keys()]).toEqual(["powershell", "bash"]);
    expect(tools.get("bash")?.parameters).toMatchObject({ required: ["command", "cwd"] });
  });
});

describe("shell tool working directories", () => {
  test("the remote tool starts a session on a target of its OS", async () => {
    const { run, startRemote } = register("linux", [linuxTarget, windowsTarget]);
    await expect(run("powershell", "ssh://win/C:/Users/dev/project")).rejects.toThrow(
      started.message,
    );
    const remote = startRemote.mock.calls[0]?.[0].remote;
    expect(remote?.location.source).toBe("ssh://win/C:/Users/dev/project");
    expect(remote?.backend.target.os).toBe("windows");
  });

  test("the local tool also covers targets of its own OS", async () => {
    const linux = register("linux", [linuxTarget, windowsTarget]);
    await expect(linux.run("bash", "ssh://box/home/dev")).rejects.toThrow(started.message);
    const windows = register("win32", [linuxTarget, windowsTarget]);
    await expect(windows.run("powershell", "ssh://win/C:/Users/dev")).rejects.toThrow(
      started.message,
    );
  });

  test("the remote tool rejects a local or missing working directory", async () => {
    const { run, startRemote } = register("linux", [windowsTarget]);
    await expect(run("powershell", "/tmp")).rejects.toThrow(/only on a Windows machine/);
    await expect(run("powershell", undefined)).rejects.toThrow(/only on a Windows machine/);
    expect(startRemote).not.toHaveBeenCalled();
  });

  test("a tool rejects a target of the other OS and names the tool that accepts it", async () => {
    const linux = register("linux", [linuxTarget, windowsTarget]);
    await expect(linux.run("bash", "ssh://win/C:/Users/dev")).rejects.toThrow(
      /Windows machine.*powershell/,
    );
    await expect(linux.run("powershell", "ssh://box/home/dev")).rejects.toThrow(
      /Linux machine.*bash/,
    );
    const windows = register("win32", [linuxTarget, windowsTarget]);
    await expect(windows.run("powershell", "ssh://box/home/dev")).rejects.toThrow(
      /Linux machine.*bash/,
    );
    await expect(windows.run("bash", "ssh://win/C:/Users/dev")).rejects.toThrow(
      /Windows machine.*powershell/,
    );
    expect(linux.startRemote).not.toHaveBeenCalled();
    expect(windows.startRemote).not.toHaveBeenCalled();
  });
});

test("the remote shell follows the target OS", () => {
  expect(remoteShellProfile("linux")).toMatchObject({ executable: "/bin/bash", family: "posix" });
  const powershell = remoteShellProfile("windows");
  expect(powershell).toMatchObject({ executable: "powershell.exe", family: "powershell" });
  expect(powershell.commandArgs("Get-Date").at(-1)).toMatch(/GIT_PAGER='cat'.*Get-Date$/u);
  // PowerShell accepts `using` only at the start.
  expect(powershell.commandArgs("using namespace System").at(-1)).toBe("using namespace System");
});
