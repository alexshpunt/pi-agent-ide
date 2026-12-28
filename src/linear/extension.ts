import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerSource } from "#src/api/source.ts";
import { linearSource } from "./source.ts";

/** Texts of Linear at `linear:` addresses. Actions, such as a new state, are commands of `linear-axi`. */
export default function registerLinear(pi: ExtensionAPI): Promise<void> {
  return registerSource(pi, linearSource);
}
