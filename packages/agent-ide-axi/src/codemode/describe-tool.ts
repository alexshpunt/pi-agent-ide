import { createModuleHost, registerScriptModules } from "./modules.ts";
import { type LaterNews, scriptToolDescription } from "./script-tool.ts";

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
  await registerScriptModules(host, config);
  return scriptToolDescription(host.getAllTools(), news);
}
