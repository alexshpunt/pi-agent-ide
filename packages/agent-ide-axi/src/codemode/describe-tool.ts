import { createModuleHost, registerScriptModules } from "./modules.ts";
import type { NamedServer } from "#src/mcp-servers/server-lines.ts";
import { agentEntry, serversFile } from "#src/mcp-servers/servers-file.ts";
import { type LaterNews, type ScriptLimits, scriptToolDescription } from "./script-tool.ts";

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
  limits?: ScriptLimits,
): Promise<string> {
  const { host, config } = await createModuleHost({ cwd, sessionId: "description", onError });
  // An installation would stop in the middle with this process, and its lock would stop the chat.
  const disabled = [...config.disabled, "ide.programs"];
  await registerScriptModules(host, { ...config, disabled }, PACKAGE_LIMIT_MS);
  // A package learns the folder here, and some addresses work only in some projects.
  await host.emit("session_start", { reason: "startup" });
  return scriptToolDescription(host.getAllTools(), news, await serversThatAreOn(onError), limits);
}

/** The agent works also when the list is broken. Its scripts get the reason. */
export async function serversThatAreOn(
  onError: (error: unknown) => void,
): Promise<readonly NamedServer[]> {
  const file = serversFile();
  const entry = agentEntry();
  const ofAgent = entry === undefined ? [] : [await serverOfAgent(entry)];
  if (file === undefined) return ofAgent;
  const { readServers } = await import("#src/mcp-servers/server-list.ts");
  try {
    return [...ofAgent, ...(await readServers(file)).filter(({ isOn }) => isOn)];
  } catch (error) {
    onError(error);
    return ofAgent;
  }
}

async function serverOfAgent(entry: string): Promise<NamedServer> {
  const { agentServer } = await import("#src/mcp-servers/agent-server.ts");
  return agentServer(entry);
}
