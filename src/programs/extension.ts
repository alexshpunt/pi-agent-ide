import { stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { connectDoctorPlugin } from "pi-agent-doctor/api/connect-plugin";
import {
  DOCTOR_API_VERSION,
  DOCTOR_PROTOCOL,
  type DoctorFinding,
} from "pi-agent-doctor/api/plugin-protocol";

import { setInstalledProgramFolders } from "#src/plugins/pi-agent-ide-terminal/src/search-programs.ts";
import { type PlatformLock, type Program, PROGRAMS, type ProgramId } from "./catalog.ts";
import { programState, type ProgramState } from "./detect.ts";
import { commandFolder, installPrograms, isInstalled, programFolder } from "./installer.ts";

const STATUS = "agent-ide-programs";
/** A machine without a network must not see the same message at each start. */
const RETRY_MS = 24 * 60 * 60 * 1000;

export interface ProgramsOptions {
  /** The folder for the programs. */
  readonly root: string;
  /** Undefined when we have no programs for this system. */
  readonly lock: PlatformLock | undefined;
  readonly env: NodeJS.ProcessEnv;
}

/** Installs the programs that agents expect in Bash and that this machine does not have. */
export function createProgramsExtension({ root, lock, env }: ProgramsOptions) {
  const folderOf = (program: Program, platform: PlatformLock) => {
    const locked = platform.programs[program.id];
    const folder = programFolder(root, program, locked);
    return { folder, commands: commandFolder(folder, program, locked) };
  };
  const failure = path.join(root, "failed.txt");

  return async function registerPrograms(pi: ExtensionAPI): Promise<void> {
    const stop = new AbortController();

    async function start(platform: PlatformLock, context: ExtensionContext): Promise<void> {
      const states = new Map<ProgramId, ProgramState>();
      for (const program of PROGRAMS)
        states.set(program.id, await programState(program, env, stop.signal));
      const folders = (wanted: (state: ProgramState | undefined) => boolean) =>
        PROGRAMS.filter(({ id }) => wanted(states.get(id))).map(
          (program) => folderOf(program, platform).commands,
        );
      setInstalledProgramFolders({
        first: folders((state) => state === "broken"),
        last: folders((state) => state !== "broken"),
      });
      const missing: Program[] = [];
      for (const program of PROGRAMS)
        if (
          states.get(program.id) !== "present" &&
          !(await isInstalled(folderOf(program, platform).folder))
        )
          missing.push(program);
      if (missing.length === 0 || !context.hasUI || env.PI_OFFLINE) return;
      const failedAt = await stat(failure).then(
        ({ mtimeMs }) => mtimeMs,
        () => 0,
      );
      if (Date.now() - failedAt < RETRY_MS) return;

      const result = await installPrograms({
        root,
        lock: platform,
        programs: missing,
        signal: stop.signal,
        onProgram(program, index) {
          context.ui.setStatus(
            STATUS,
            `Installing ${program.name} for the agent (${index + 1} of ${missing.length})`,
          );
        },
      });
      context.ui.setStatus(STATUS, undefined);
      if (result === undefined) return;
      if (result.installed.length > 0)
        context.ui.notify(
          `Installed for the agent: ${names(result.installed)}. They are in ${root}`,
          "info",
        );
      if (result.failed.length > 0) {
        const reasons = result.failed.map(({ program, reason }) => `${program.name}: ${reason}`);
        await writeFile(failure, reasons.join("\n"));
        context.ui.notify(
          `Could not install programs for the agent. The next attempt is tomorrow.\n${reasons.join("\n")}`,
          "warning",
        );
      }
    }

    pi.on("session_start", (_event, context) => {
      if (lock === undefined) return;
      // The start of Pi does not wait for the programs.
      start(lock, context).catch((error: unknown) => {
        if (stop.signal.aborted) return;
        context.ui.setStatus(STATUS, undefined);
        context.ui.notify(`Could not install programs for the agent: ${String(error)}`, "warning");
      });
    });
    pi.on("session_shutdown", () => {
      stop.abort();
    });

    await connectDoctorPlugin(pi, {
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
                if (lock !== undefined && (await isInstalled(folderOf(program, lock).folder)))
                  return { status: "pass", message: `${program.name} is installed by the IDE` };
                return { status: "warn", message: `${program.name} is missing` };
              }),
            );
          },
        });
      },
    });
  };
}

function names(programs: readonly Program[]): string {
  return programs.map(({ name }) => name).join(", ");
}
