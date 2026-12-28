import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerSource } from "#src/api/source.ts";
import { createGitHubSource } from "./source.ts";

/** Texts of GitHub at `github:` addresses. Actions, such as a merge, are commands of `gh`. */
export default function registerGitHub(pi: ExtensionAPI): Promise<void> {
  return registerSource(pi, createGitHubSource());
}
