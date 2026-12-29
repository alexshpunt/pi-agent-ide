import { access, constants } from "node:fs/promises";
import path from "node:path";

import spawn from "cross-spawn";
import { isExecutableAvailable } from "pi-agent-doctor/api/executable";

import type { Program } from "./catalog.ts";

/** `broken`: a command with this name is in `PATH`, but it only offers to install the program. */
export type ProgramState = "present" | "missing" | "broken";

export async function programState(
  program: Program,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ProgramState> {
  // The tools of a project do not count, because the agent also works in other folders.
  const nowhere = path.parse(process.cwd()).root;
  for (const command of program.commands)
    if (!(await isExecutableAvailable(command, nowhere, env, signal))) return "missing";
  if (program.id === "python" && !(await pythonWorks(env))) return "broken";
  return "present";
}

/** Windows and macOS have a `python` that opens a store or an installer. */
async function pythonWorks(env: NodeJS.ProcessEnv): Promise<boolean> {
  if (process.platform === "win32") return succeeds("python", ["--version"], env);
  if (process.platform !== "darwin") return true;
  const folders = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const folder of folders) {
    const executable = path.join(folder, "python3");
    const found = await access(executable, constants.X_OK).then(
      () => true,
      () => false,
    );
    // A start of the replacement in /usr/bin would open a dialog.
    if (found) return executable !== "/usr/bin/python3" || succeeds("xcode-select", ["-p"], env);
  }
  return false;
}

function succeeds(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      env,
      stdio: "ignore",
      timeout: 10_000,
      windowsHide: true,
    });
    child.on("error", () => {
      resolve(false);
    });
    child.on("close", (code) => {
      resolve(code === 0);
    });
  });
}
