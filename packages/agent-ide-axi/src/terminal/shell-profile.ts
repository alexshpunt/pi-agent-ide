import os from "node:os";
import path from "node:path";

import type { SshTargetOs } from "#src/backend/identity.ts";
import type { ShellProfile } from "./types.ts";

/** A pager would wait for a key in the terminal of an agent. */
export const WITHOUT_PAGER = {
  PAGER: "cat",
  GIT_PAGER: "cat",
  SYSTEMD_PAGER: "cat",
  GH_PAGER: "cat",
} as const;

// Another machine does not get the environment of this process, and its login files can set a pager.
const POSIX_WITHOUT_PAGER = `export ${assignments((name) => `${name}=cat`).join(" ")}; `;
const POWERSHELL_WITHOUT_PAGER = assignments((name) => `$env:${name}='cat'; `).join("");

function assignments(assign: (name: string) => string): string[] {
  return Object.keys(WITHOUT_PAGER).map((name) => assign(name));
}

/** Windows SSH sessions use Windows PowerShell, which every supported Windows target has. */
export const remotePowershellProfile: ShellProfile = {
  executable: "powershell.exe",
  displayName: "Windows PowerShell over SSH",
  family: "powershell",
  commandArgs: (command) => [
    "-NoLogo",
    "-NoProfile",
    "-Command",
    // PowerShell accepts these two words only at the start of a script.
    /^\s*(?:using|param)\b/iu.test(command) ? command : POWERSHELL_WITHOUT_PAGER + command,
  ],
};

/** The shell a target runs, chosen by its declared OS and not by the local platform. */
export function remoteShellProfile(os: SshTargetOs): ShellProfile {
  return os === "windows" ? remotePowershellProfile : remoteBashProfile;
}

/** Linux SSH sessions use Bash, independently of the local platform shell. */
export const remoteBashProfile: ShellProfile = {
  executable: "/bin/bash",
  displayName: "Bash over SSH",
  family: "posix",
  commandArgs: (command) => ["-lc", POSIX_WITHOUT_PAGER + command],
};
const WINDOWS_SHELL = /^(?:cmd|powershell|pwsh(?:-preview)?)(?:\.exe)?$/iu;

/** Resolve the shell configured for the current user and describe its command syntax. */
export function resolveShellProfile(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): ShellProfile {
  if (platform === "win32") {
    const configured = environment.SHELL?.trim() ?? "";
    // Git Bash and Claude Code set SHELL to a Bash, which does not run PowerShell commands.
    const executable = WINDOWS_SHELL.test(path.win32.basename(configured))
      ? configured
      : "powershell.exe";
    const basename = path.win32.basename(executable).toLowerCase();
    if (basename === "cmd" || basename === "cmd.exe") {
      return {
        executable,
        displayName: "Command Prompt",
        family: "cmd",
        commandArgs: (command) => ["/d", "/s", "/c", command],
      };
    }
    return {
      executable,
      displayName: basename.startsWith("pwsh") ? "PowerShell" : "Windows PowerShell",
      family: "powershell",
      commandArgs: (command) => ["-NoLogo", "-NoProfile", "-Command", command],
    };
  }

  const executable =
    environment.SHELL?.trim() ||
    accountShell() ||
    (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const basename = path.basename(executable);
  return {
    executable,
    displayName: basename === "zsh" ? "zsh" : basename === "bash" ? "Bash" : basename,
    family: "posix",
    commandArgs: (command) => ["-c", command],
  };
}

/** The login shell of the current user, or `/bin/sh` when the account entry is missing. */
function accountShell(): string | undefined {
  try {
    return os.userInfo().shell ?? undefined;
  } catch {
    return "/bin/sh";
  }
}

/** Return concise syntax guidance for the shell exposed to the agent. */
export function shellSyntaxGuidance(profile: ShellProfile): string {
  switch (profile.family) {
    case "powershell": {
      return "Write PowerShell syntax. Use PowerShell cmdlets, `$env:NAME` for environment variables, and `;` or pipelines to compose commands.";
    }
    case "cmd": {
      return "Write Command Prompt syntax. Use `%NAME%` for environment variables and `&&` to chain successful commands.";
    }
    case "posix": {
      return `Write ${profile.displayName} syntax. Use POSIX-style paths, \`$NAME\` for environment variables, and \`&&\` or pipelines to compose commands.`;
    }
  }
}
