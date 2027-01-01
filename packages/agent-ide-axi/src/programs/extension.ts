import { stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Host } from "agent-ide-host";
import { connectDoctorPlugin } from "pi-agent-doctor/api/connect-plugin";
import {
  DOCTOR_API_VERSION,
  DOCTOR_PROTOCOL,
  type DoctorFinding,
} from "pi-agent-doctor/api/plugin-protocol";

import { setInstalledProgramFolders } from "#src/terminal/search-programs.ts";
import { type PlatformLock, type Program, PROGRAMS, type ProgramId } from "./catalog.ts";
import { programState, type ProgramState } from "./detect.ts";
import { commandFolder, installPrograms, isInstalled, programFolder } from "./installer.ts";

/** A machine without a network must not give the same message at each start. */
const RETRY_MS = 24 * 60 * 60 * 1000;

export interface ProgramsOptions {
  /** The folder for the programs. */
  readonly root: string;
  /** Undefined when we have no programs for this system. */
  readonly lock: PlatformLock | undefined;
  readonly env: NodeJS.ProcessEnv;
}

/** Where a program with a screen shows the installation. */
export interface ProgramsView {
  /** False when nobody would see the installation. Then it does not start. */
  isVisible(): boolean;
  /** Undefined when the installation is over. */
  showProgress(text: string | undefined): void;
  showResult(text: string, level: "info" | "warning"): void;
}

/** Installs the programs that agents expect in Bash and that this machine does not have. */
export async function registerProgramInstaller(
  host: Host,
  { root, lock, env }: ProgramsOptions,
  view: ProgramsView = messagesTo(host),
): Promise<void> {
  const stop = new AbortController();
  let installation: Promise<void> | undefined;

  host.on("session_start", () => {
    if (lock === undefined) return;
    // The first script can come before the search for the programs ends.
    setInstalledProgramFolders({ first: [], last: commandFolders(root, lock, PROGRAMS) });
    // The start of the session does not wait for the programs.
    installation = installMissing({ root, lock, env }, view, stop.signal).catch(
      (error: unknown) => {
        if (stop.signal.aborted) return;
        view.showProgress(undefined);
        view.showResult(`Could not install programs for the agent: ${String(error)}`, "warning");
      },
    );
  });
  host.on("session_shutdown", async () => {
    stop.abort();
    // An installation that stops in the middle removes its files and its lock.
    await installation;
  });

  await connectDoctorPlugin(host, {
    protocol: DOCTOR_PROTOCOL,
    apiVersion: DOCTOR_API_VERSION,
    id: "ide-programs",
    setup(api) {
      api.addCheck({
        id: "programs",
        title: "Programs for the agent",
        async run({ workspace, signal }): Promise<readonly DoctorFinding[]> {
          if (workspace !== undefined) return [];
          return Promise.all(
            PROGRAMS.map(async (program): Promise<DoctorFinding> => {
              if ((await programState(program, env, signal)) === "present")
                return { status: "pass", message: `${program.name} is on this machine` };
              if (lock !== undefined && (await isInstalled(folderOf(root, lock, program))))
                return { status: "pass", message: `${program.name} is installed by the IDE` };
              return { status: "warn", message: `${program.name} is missing` };
            }),
          );
        },
      });
    },
  });
}

/** Without a screen, the agent reads the result with the result of its next script. */
function messagesTo(host: Pick<Host, "sendMessage">): ProgramsView {
  return {
    isVisible: () => true,
    showProgress() {},
    showResult(text) {
      host.sendMessage({ customType: "programs-installed", content: text, display: true });
    },
  };
}

async function installMissing(
  { root, lock, env }: ProgramsOptions & { readonly lock: PlatformLock },
  view: ProgramsView,
  signal: AbortSignal,
): Promise<void> {
  const states = new Map<ProgramId, ProgramState>();
  for (const program of PROGRAMS) states.set(program.id, await programState(program, env, signal));
  signal.throwIfAborted();
  const isBroken = ({ id }: Program) => states.get(id) === "broken";
  setInstalledProgramFolders({
    first: commandFolders(root, lock, PROGRAMS.filter(isBroken)),
    last: commandFolders(
      root,
      lock,
      PROGRAMS.filter((program) => !isBroken(program)),
    ),
  });
  const missing: Program[] = [];
  for (const program of PROGRAMS)
    if (states.get(program.id) !== "present" && !(await isInstalled(folderOf(root, lock, program))))
      missing.push(program);
  if (missing.length === 0 || !view.isVisible() || env.PI_OFFLINE) return;
  const failure = path.join(root, "failed.txt");
  const failedAt = await stat(failure).then(
    ({ mtimeMs }) => mtimeMs,
    () => 0,
  );
  if (Date.now() - failedAt < RETRY_MS) return;

  const result = await installPrograms({
    root,
    lock,
    programs: missing,
    signal,
    onProgram({ name }, index) {
      view.showProgress(`Installing ${name} for the agent (${index + 1} of ${missing.length})`);
    },
  });
  view.showProgress(undefined);
  if (result === undefined) return;
  if (result.installed.length > 0)
    view.showResult(
      `Installed for the agent: ${names(result.installed)}. They are in ${root}`,
      "info",
    );
  if (result.failed.length > 0) {
    const reasons = result.failed.map(({ program, reason }) => `${program.name}: ${reason}`);
    await writeFile(failure, reasons.join("\n"));
    view.showResult(
      `Could not install programs for the agent. The next attempt is tomorrow.\n${reasons.join("\n")}`,
      "warning",
    );
  }
}

function folderOf(root: string, lock: PlatformLock, program: Program): string {
  return programFolder(root, program, lock.programs[program.id]);
}

function commandFolders(root: string, lock: PlatformLock, programs: readonly Program[]): string[] {
  return programs.map((program) =>
    commandFolder(folderOf(root, lock, program), program, lock.programs[program.id]),
  );
}

function names(programs: readonly Program[]): string {
  return programs.map(({ name }) => name).join(", ");
}
