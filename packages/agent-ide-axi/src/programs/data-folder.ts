import { homedir } from "node:os";
import path from "node:path";

/** The folder of this person for programs that the IDE downloads. It needs no administrator. */
export function ideDataFolder(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  return process.platform === "win32"
    ? path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "pi-agent-ide")
    : path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "pi-agent-ide");
}
