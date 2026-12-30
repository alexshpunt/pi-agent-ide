import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { writeSshTempFiles } from "agent-ide-axi/backend/ssh-temp-files";
import type { SshTarget } from "agent-ide-axi/backend/ssh";
import type { ShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

// The command keeps a real terminal for its output. Only its input comes from the file, which is
// gone before the command starts: descriptor 3 keeps the text readable.
const POSIX_LAUNCHER = 'exec 3<"$0/input"; rm -rf "$0"; exec "$@" <&3 3<&-';

// PowerShell gives its own input to the programs that it starts, but `$input` stays empty.
// `ReadAllLines` fills it. Without the last line, a failed program would give exit code 0.
const POWERSHELL_COMMAND = [
  "[IO.File]::ReadAllLines($env:PI_STDIN + 'input') | . ([scriptblock]::Create(",
  "[IO.File]::ReadAllText($env:PI_STDIN + 'command') + [char]10 + 'if (-not $?) { exit 1 }'))",
].join("");

/** A shell that runs `command` with `text` as its input, on this machine or on `target`. */
export async function shellWithInput(
  shell: ShellProfile,
  command: string,
  text: string,
  target?: SshTarget,
  signal?: AbortSignal,
): Promise<ShellProfile> {
  if (shell.family === "cmd") throw new Error("stdin needs PowerShell or a POSIX shell.");
  const files: Readonly<Record<string, string>> =
    shell.family === "posix"
      ? { input: text }
      : { input: text, command, "run.cmd": launcher(shell) };
  const directory = await (target === undefined
    ? writeLocal(files)
    : writeSshTempFiles(target, files, signal));
  return shell.family === "posix"
    ? {
        ...shell,
        executable: "/bin/sh",
        commandArgs: () => [
          "-c",
          POSIX_LAUNCHER,
          directory,
          shell.executable,
          ...shell.commandArgs(command),
        ],
      }
    : {
        ...shell,
        executable: "cmd.exe",
        commandArgs: () => ["/d", "/c", path.win32.join(directory, "run.cmd")],
      };
}

/** Only `cmd` can redirect the input of PowerShell without a pipe for its output. */
function launcher(shell: ShellProfile): string {
  const arguments_ = shell.commandArgs(POWERSHELL_COMMAND).map((value) => `"${value}"`);
  return [
    "@echo off",
    'set "PI_STDIN=%~dp0"',
    `"${shell.executable}" ${arguments_.join(" ")} < "%~dp0input"`,
    "set PI_EXIT=%errorlevel%",
    // One line, because the file deletes itself.
    'rd /s /q "%~dp0." & exit %PI_EXIT%',
    "",
  ].join("\r\n");
}

async function writeLocal(files: Readonly<Record<string, string>>): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pi-stdin-"));
  for (const [name, text] of Object.entries(files))
    await writeFile(path.join(directory, name), text);
  return directory;
}
