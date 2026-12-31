import os from "node:os";
import path from "node:path";

/** The folder where Pi keeps its settings and packages. Programs without Pi use it too. */
export function agentDirectoryOf(
  environment: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const configured = environment.PI_CODING_AGENT_DIR?.trim();
  return configured ? path.resolve(configured) : path.join(home, ".pi", "agent");
}
