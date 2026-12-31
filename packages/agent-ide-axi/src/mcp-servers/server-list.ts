import { readFile } from "node:fs/promises";
import path from "node:path";

import { type McpServerConfigResult, validateMcpServerConfig } from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { LoginStore } from "./login-store.ts";

/** The program around the agent keeps the list of the user in this file. */
const FILE_VARIABLE = "CODEMODE_MCP_SERVERS";

const listSchema = Type.Object({ servers: Type.Array(Type.Unknown()) });
const serverSchema = Type.Object({
  // It becomes the name of a file.
  id: Type.String({ pattern: "^[\\w-]+$" }),
  name: Type.String({ minLength: 1 }),
  note: Type.Optional(Type.String()),
  on: Type.Boolean(),
  tools_off: Type.Optional(Type.Array(Type.String())),
});

/** One MCP server of the user. */
export interface McpServer {
  readonly id: string;
  /** Scripts call the server by it. */
  readonly name: string;
  /** What it is for, in the words of the user. */
  readonly note: string;
  readonly isOn: boolean;
  /** The tools that scripts cannot call, with the names of the server. */
  readonly toolsOff: ReadonlySet<string>;
  /** How to connect, or why the entry is wrong. */
  readonly reach: McpServerConfigResult;
  readonly login: LoginStore;
}

/** The file with the list, or undefined when the program around the agent has none. */
export function serversFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[FILE_VARIABLE] || undefined;
}

/** The servers of the user, also those that are off. No message of an error has a part of the file. */
export async function readServers(file: string): Promise<readonly McpServer[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    // The file comes with the first server.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const list = parsed(text);
  if (!Value.Check(listSchema, list)) throw new Error(`${file} is not a list of MCP servers.`);
  const logins = path.join(path.dirname(file), "logins");
  return list.servers.map((entry, index) => {
    if (!Value.Check(serverSchema, entry))
      throw new Error(`Entry ${index + 1} of ${file} is not an MCP server.`);
    return {
      id: entry.id,
      name: entry.name,
      note: entry.note ?? "",
      isOn: entry.on,
      toolsOff: new Set(entry.tools_off),
      reach: validateMcpServerConfig(entry.name, entry),
      login: new LoginStore(path.join(logins, `${entry.id}.json`)),
    };
  });
}

/** The error of the parser could repeat a secret. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
