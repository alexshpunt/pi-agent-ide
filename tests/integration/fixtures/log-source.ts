import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSource } from "pi-agent-ide/api/source";

/** `log:NAME` is the file NAME.log, and `log:` alone is a help text. */
export default async function registerLogSource(pi: ExtensionAPI): Promise<void> {
  await registerSource(pi, {
    scheme: "log:",
    example: "log:NAME",
    read: () => Promise.resolve("log:NAME gives one log."),
    file: (address, { cwd }) =>
      Promise.resolve(
        address === "log:" ? undefined : path.join(cwd, `${address.slice("log:".length)}.log`),
      ),
  });
}
