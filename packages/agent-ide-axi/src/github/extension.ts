import type { Host } from "agent-ide-host";

import { registerSource } from "#src/api/source.ts";
import { createGitHubSource } from "./source.ts";

/** Texts of GitHub at `github:` addresses. Actions, such as a merge, are commands of `gh`. */
export default function registerGitHub(host: Host): Promise<void> {
  return registerSource(host, createGitHubSource());
}
