import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { PlatformLock, ProgramLock } from "./catalog.ts";
import { ideDataFolder } from "./data-folder.ts";
import { createProgramsExtension } from "./extension.ts";
import programs from "./programs.lock.json" with { type: "json" };

export default async function registerPrograms(pi: ExtensionAPI): Promise<void> {
  await createProgramsExtension({
    root: path.join(ideDataFolder(process.env), "programs"),
    lock: platformLock(),
    env: process.env,
  })(pi);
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
