import { registerSource, type Host } from "pi-agent-ide/api/source";
import { createGitHubSource } from "./source.ts";

/** Texts of GitHub at `github:` addresses. Actions, such as a merge, are commands of `gh`. */
export default function registerGitHub(host: Host): Promise<void> {
  return registerSource(host, createGitHubSource());
}
