/** The name of a server in a script, where `-` is no part of a name. */
export function namespaceOf(name: string): string {
  return name.replaceAll(/\W/gu, "_");
}

/** What the description of the script tool needs of a server. */
export interface NamedServer {
  readonly name: string;
  readonly note: string;
}

const USAGE = `// The tools of MCP servers: tools.<server>.<tool>(input). api("<server>") returns them with their inputs.
declare function api(...servers: string[]): Promise<string>;`;

/** A shorter part of a note tells nothing. */
const SHORTEST_NOTE = 12;

/**
 * The part of the description about the servers, with one line for each. The notes become shorter
 * together until all fits, and then the last servers are only in `api()`.
 */
export function serverLines(servers: readonly NamedServer[], limit: number): string {
  if (servers.length === 0) return "";
  const longest = Math.max(...servers.map(({ note }) => note.length));
  for (let length = longest; length >= SHORTEST_NOTE; length--) {
    const text = [USAGE, ...servers.map((server) => lineOf(server, length))].join("\n");
    if (text.length <= limit) return text;
  }
  const names = servers.map((server) => lineOf(server, 0));
  for (let count = names.length; count > 0; count--) {
    const rest = count === names.length ? [] : [`// and ${names.length - count} more`];
    const text = [USAGE, ...names.slice(0, count), ...rest].join("\n");
    if (text.length <= limit) return text;
  }
  return USAGE;
}

function lineOf({ name, note }: NamedServer, length: number): string {
  const [line = ""] = note.trim().split("\n");
  if (line === "" || length === 0) return `// ${namespaceOf(name)}`;
  const short = line.length <= length ? line : `${line.slice(0, length - 1).trimEnd()}…`;
  return `// ${namespaceOf(name)}: ${short}`;
}
