import os from "node:os";

import type { OAuthChallenge, McpOAuthState } from "@earendil-works/pi-mcp/oauth";

import { connect, failureOf, LoginNeededError } from "#src/mcp-servers/connection.ts";
import { logIn } from "#src/mcp-servers/log-in.ts";
import { loginOf, type McpServer, readServers } from "#src/mcp-servers/server-list.ts";
import { serversFile } from "#src/mcp-servers/servers-file.ts";

const USAGE = "Usage: agent-ide-axi mcp-servers check|login|logout <id>\n";

/** What the settings show about a server. */
type Outcome =
  | {
      readonly state: "ready";
      readonly tools: readonly ShownTool[];
      readonly login: boolean;
      /** The servers do not tell whose login it is. */
      readonly account: null;
    }
  | { readonly state: "login"; readonly reason?: string }
  | { readonly state: "failed"; readonly reason: string };

interface ShownTool {
  readonly name: string;
  readonly description: string;
  /** It can do more than read. */
  readonly changes: boolean;
}

/**
 * What the settings of the program around the agent need for one server of the list: its state and
 * its tools, and the start and the end of a login. Each line of the output is a JSON object.
 */
export async function runMcpServersCommand([action, id]: readonly string[]): Promise<number> {
  const file = serversFile();
  if (id === undefined || !["check", "login", "logout"].includes(action ?? "")) {
    process.stderr.write(USAGE);
    return 2;
  }
  if (file === undefined) {
    process.stderr.write("CODEMODE_MCP_SERVERS must be the path of the list of the servers.\n");
    return 2;
  }
  const cancelled = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => cancelled.abort());

  if (action === "logout") {
    await loginOf(file, id).delete();
    return 0;
  }
  const server = (await readServers(file)).find((entry) => entry.id === id);
  try {
    if (server === undefined) await print({ state: "failed", reason: "It is not in the list." });
    else if (action === "check") await print(await check(server, cancelled.signal));
    else await print(await checkedLogin(server, cancelled.signal));
  } catch (error) {
    // Nobody waits for the outcome any more.
    if (!cancelled.signal.aborted) throw error;
  }
  return 0;
}

async function checkedLogin(server: McpServer, signal: AbortSignal): Promise<Outcome> {
  let challenge: OAuthChallenge | undefined;
  const outcome = await check(server, signal, (told) => {
    challenge = told;
  });
  if (outcome.state !== "login" || server.reach.kind !== "http") return outcome;
  try {
    await logIn(server, server.reach.config, {
      challenge,
      signal,
      onPage: (url) => void print({ url }),
    });
  } catch (error) {
    signal.throwIfAborted();
    return { state: "login", reason: (error as Error).message };
  }
  return check(server, signal);
}

async function check(
  server: McpServer,
  signal: AbortSignal,
  onChallenge?: (challenge: OAuthChallenge) => void,
): Promise<Outcome> {
  try {
    const { client, close } = await connect(server, {
      cwd: os.homedir(),
      signal,
      ...(onChallenge !== undefined && { onChallenge }),
    });
    try {
      const tools = client.serverCapabilities?.tools ? await client.listTools({ signal }) : [];
      return {
        state: "ready",
        tools: tools.map(({ name, description = "", annotations }) => ({
          name,
          description,
          changes: annotations?.readOnlyHint !== true,
        })),
        login: isLoggedIn(await server.login.load(), server),
        account: null,
      };
    } catch (error) {
      throw await failureOf(error, server);
    } finally {
      await close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof LoginNeededError) return { state: "login" };
    return { state: "failed", reason: (error as Error).message };
  }
}

function isLoggedIn(login: McpOAuthState | undefined, { reach }: McpServer): boolean {
  if (reach.kind !== "http" || login?.tokens === undefined) return false;
  // A login counts only for the address that it was made for.
  return login.serverUrl === new URL(reach.config.url).href;
}

/** Windows writes to a pipe later, and the process ends right after the last line. */
async function print(line: Outcome | { readonly url: string }): Promise<void> {
  await new Promise((resolve) => process.stdout.write(`${JSON.stringify(line)}\n`, resolve));
}
