import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSource } from "pi-agent-ide/api/source";

/** `log:NAME` is the file NAME.log, and `log:` alone is a help text. */
export default async function registerLogSource(pi: ExtensionAPI): Promise<void> {
  await registerSource(pi, {
    scheme: "log:",
    example: "log:NAME",
    help: "log:NAME gives one log.",
    read: (address) => Promise.reject(new Error(`${address} has no text.`)),
    file: (address, { cwd }) =>
      Promise.resolve(path.join(cwd, `${address.slice("log:".length)}.log`)),
  });
}
