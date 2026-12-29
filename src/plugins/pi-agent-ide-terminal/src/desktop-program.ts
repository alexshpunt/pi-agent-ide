import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import path from "node:path";

let bundled: { readonly folder: string | undefined } | undefined;

/** The folder of the desktop-axi command, or undefined on a machine without a Windows desktop. */
export function desktopProgramFolder(): string | undefined {
  bundled ??= { folder: hasWindowsDesktop() ? findFolder() : undefined };
  return bundled.folder;
}

function hasWindowsDesktop(): boolean {
  if (process.platform === "linux") return release().toLowerCase().includes("microsoft");
  return process.platform === "win32";
}

function findFolder(): string | undefined {
  const name = "@alexshpunt/desktop-axi";
  return createRequire(import.meta.url)
    .resolve.paths(name)
    ?.map((folder) => path.join(folder, name, "bin"))
    .find((folder) => existsSync(folder));
}
