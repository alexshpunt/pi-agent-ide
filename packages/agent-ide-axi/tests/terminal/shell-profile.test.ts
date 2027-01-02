import os from "node:os";
import { afterEach, describe, expect, test, vi } from "vitest";

import { resolveShellProfile, shellSyntaxGuidance } from "#src/terminal/shell-profile.ts";

describe("terminal shell profile", () => {
  afterEach(() => vi.restoreAllMocks());

  test("uses the configured Unix shell and describes its syntax", () => {
    const profile = resolveShellProfile("linux", { SHELL: "/custom/bin/bash" });

    expect(profile).toMatchObject({
      executable: "/custom/bin/bash",
      displayName: "Bash",
      family: "posix",
    });
    expect(profile.commandArgs("printf ok")).toEqual(["-c", "printf ok"]);
    expect(shellSyntaxGuidance(profile)).toContain("Bash syntax");
  });

  test("falls back to /bin/sh when the account entry of the user is missing", () => {
    vi.spyOn(os, "userInfo").mockImplementation(() => {
      throw new Error("A system error occurred: uv_os_get_passwd returned ENOENT");
    });

    expect(resolveShellProfile("linux", {}).executable).toBe("/bin/sh");
    expect(resolveShellProfile("linux", { SHELL: "/bin/zsh" }).executable).toBe("/bin/zsh");
  });

  // Git Bash sets SHELL for its programs, and Claude Code on Windows does too.
  test.each(["/usr/bin/bash", "C:\\Program Files\\Git\\bin\\bash.exe"])(
    "does not give PowerShell commands to %s on Windows",
    (SHELL) => {
      expect(resolveShellProfile("win32", { SHELL })).toMatchObject({
        executable: "powershell.exe",
        family: "powershell",
      });
    },
  );

  test("uses PowerShell on Windows unless the user configured another shell", () => {
    const profile = resolveShellProfile("win32", {});

    expect(profile).toMatchObject({
      executable: "powershell.exe",
      displayName: "Windows PowerShell",
      family: "powershell",
    });
    expect(profile.commandArgs("Write-Output ok")).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-Command",
      "Write-Output ok",
    ]);
  });

  test("honors a configured Windows command shell", () => {
    const profile = resolveShellProfile("win32", { SHELL: "C:\\Windows\\System32\\cmd.exe" });

    expect(profile.family).toBe("cmd");
    expect(profile.commandArgs("echo ok")).toEqual(["/d", "/s", "/c", "echo ok"]);
  });
});
