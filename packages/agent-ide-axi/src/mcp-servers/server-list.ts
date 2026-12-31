import { readFile } from "node:fs/promises";
import path from "node:path";

import { type McpServerConfigResult, validateMcpServerConfig } from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { LoginStore } from "./login-store.ts";

const listSchema = Type.Object({ servers: Type.Array(Type.Unknown()) });
/** It becomes the name of a file. */
const idSchema = Type.String({ pattern: "^[\\w-]+$" });
const serverSchema = Type.Object({
  id: idSchema,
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
  /** It has the own tools of the agent, and they work for one of its sessions. */
  readonly isOfAgent?: boolean;
  /** Without it, scripts have all tools of the server. */
  readonly onlyTools?: ReadonlySet<string>;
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
  return list.servers.map((entry, index) => {
    const server = parseServer(entry, loginsOf(file));
    if (server === undefined)
      throw new Error(`Entry ${index + 1} of ${file} is not an MCP server.`);
    return server;
  });
}

/** Gives nothing when the entry is not one of a server. `logins` is the folder with the logins. */
export function parseServer(entry: unknown, logins: string): McpServer | undefined {
  if (!Value.Check(serverSchema, entry)) return undefined;
  return {
    id: entry.id,
    name: entry.name,
    note: entry.note ?? "",
    isOn: entry.on,
    toolsOff: new Set(entry.tools_off),
    reach: validateMcpServerConfig(entry.name, entry),
    login: new LoginStore(path.join(logins, `${entry.id}.json`)),
  };
}

/** The login of a server, also of one that is not in the list any more. */
export function loginOf(file: string, id: string): LoginStore {
  if (!Value.Check(idSchema, id))
    throw new Error("The id of an MCP server has only letters, digits, _ and -.");
  return new LoginStore(path.join(loginsOf(file), `${id}.json`));
}

function loginsOf(file: string): string {
  return path.join(path.dirname(file), "logins");
}

/** The error of the parser could repeat a secret. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
