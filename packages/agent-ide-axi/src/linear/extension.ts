import type { Host } from "agent-ide-host";

import { registerSource } from "#src/api/source.ts";
import { linearSource } from "./source.ts";

/** Texts of Linear at `linear:` addresses. Actions, such as a new state, are commands of `linear-axi`. */
export default function registerLinear(host: Host): Promise<void> {
  return registerSource(host, linearSource);
}
