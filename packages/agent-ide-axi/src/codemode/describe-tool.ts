import { createModuleHost, registerScriptModules } from "./modules.ts";
import { type LaterNews, scriptToolDescription } from "./script-tool.ts";

/** An agent waits for the description at its start, so a slow package is left out sooner. */
const PACKAGE_LIMIT_MS = 5_000;

/**
 * What a model reads about `codemode` in a folder. It loads the modules as a chat does, and they stay
 * loaded, so the process must end after it.
 */
export async function describeTool(
  cwd: string,
  news: LaterNews,
  onError: (error: unknown) => void,
): Promise<string> {
  const { host, config } = await createModuleHost({ cwd, sessionId: "description", onError });
  await registerScriptModules(host, config, PACKAGE_LIMIT_MS);
  // A package learns the folder here, and some addresses work only in some projects.
  await host.emit("session_start", { reason: "startup" });
  return scriptToolDescription(host.getAllTools(), news);
}
