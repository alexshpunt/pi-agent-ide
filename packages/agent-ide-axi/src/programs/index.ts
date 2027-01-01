import path from "node:path";

import type { Host } from "agent-ide-host";

import type { PlatformLock, ProgramLock } from "./catalog.ts";
import { ideDataFolder } from "./data-folder.ts";
import { type ProgramsView, registerProgramInstaller } from "./extension.ts";
import programs from "./programs.lock.json" with { type: "json" };

/** The view shows the installation. Without one, the agent gets a message about the result. */
export default async function registerPrograms(host: Host, view?: ProgramsView): Promise<void> {
  const options = {
    root: path.join(ideDataFolder(process.env), "programs"),
    lock: platformLock(),
    env: process.env,
  };
  await registerProgramInstaller(host, options, view);
}

function platformLock(): PlatformLock | undefined {
  // Conda has no programs for a Linux without glibc, such as Alpine.
  if (process.platform === "linux" && !hasGlibc()) return undefined;
  return (programs as ProgramLock)[`${process.platform}-${process.arch}`];
}

function hasGlibc(): boolean {
  // Without this, the report can wait for the names of network addresses.
  Object.assign(process.report, { excludeNetwork: true });
  const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
  return header.glibcVersionRuntime !== undefined;
}
