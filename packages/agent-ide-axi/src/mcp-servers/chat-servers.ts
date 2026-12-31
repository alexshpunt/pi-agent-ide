import type { CodemodeExecuteOptions, CodemodeTool } from "@earendil-works/pi-codemode";
import {
  discover,
  type DiscoveryCatalog,
  type DiscoveryGlobal,
  type DiscoveryNamespace,
  type DiscoveryTool,
  namedNamespaces,
} from "@earendil-works/pi-codemode/discovery";
import {
  findToolNamed,
  pendingNamespaceOf,
  toCodemodeIdentifier,
} from "@earendil-works/pi-codemode/names";
import { type McpClient, normalizeMcpInputSchema, toLlmContent } from "@earendil-works/pi-mcp";
import type { ToolResult } from "agent-ide-host";
import { Type } from "typebox";

import { callerDiscoveryTools, type CallerTools } from "#src/codemode/caller-tools.ts";
import type { ScriptTool } from "#src/codemode/script-host.ts";
import { agentServer, type AgentTools } from "./agent-server.ts";
import { type Connection, connect, failureOf, LoginNeededError } from "./connection.ts";
import { withoutSecrets } from "./secrets.ts";
import { type McpServer, readServers } from "./server-list.ts";

type ServerTool = Awaited<ReturnType<McpClient["listTools"]>>[number];
type CallResult = Awaited<ReturnType<McpClient["callTool"]>>;

/** `api` sends the script to the other one when a server has long instructions. */
const GLOBALS = ["api", "describeNamespace"] as const satisfies readonly DiscoveryGlobal[];

/** Where the user changes the servers. */
const SETTINGS = "Settings → MCP servers";

export interface ChatServersOptions {
  /** The list of the user. */
  readonly file?: string | undefined;
  /** The folder of the chat. The servers with a command start in it. */
  readonly cwd: string;
}

/** What a script can do with the servers of the user. */
export interface ScriptServers {
  /** The first part of the names of the tools, also for a server that is off: its call tells why. */
  readonly namespaces: NonNullable<CodemodeExecuteOptions["pendingNamespaces"]>;
  /** The tool with a name such as `docs__find_page`. It connects at its first call. */
  tool(name: string): ScriptTool;
  /** The functions that tell about the servers. */
  readonly globals: readonly CodemodeTool[];
}

/** OpenCode names a session so in its calls, and its own tools take it from there. */
const SESSION = "ai.opencode/sessionID";

/** The servers of one chat. Its scripts share the connections. */
export class ChatServers {
  readonly #open = new Map<string, OpenServer>();

  constructor(private readonly options: ChatServersOptions) {}

  /** Reads the list again, because the user can change it during the chat. */
  async forScript(agent?: AgentTools, callerTools?: CallerTools): Promise<ScriptServers> {
    const { file } = this.options;
    const ofUser = file === undefined ? [] : await readServers(file);
    // With the same name, the one of the user wins, because it is the last in the map.
    const servers = [...(agent === undefined ? [] : [agentServer(agent.entry)]), ...ofUser];
    await this.#closeChanged(servers);
    const named = new Map(servers.map((server) => [toCodemodeIdentifier(server.name), server]));
    const ofCaller = callerTools === undefined ? [] : callerDiscoveryTools(callerTools);
    return {
      namespaces: [...named.keys()],
      tool: (name) => this.#tool(name, named, agent?.session),
      globals: GLOBALS.map((name) => ({
        name,
        spread: true,
        execute: (args, { signal }) =>
          this.#describe(name, args as readonly unknown[], named, ofCaller, signal),
      })),
    };
  }

  async close(): Promise<void> {
    const open = [...this.#open.values()];
    this.#open.clear();
    await Promise.allSettled(open.map((server) => server.close()));
  }

  /** A server with a new address or key needs a new connection, and one that is off needs none. */
  async #closeChanged(servers: readonly McpServer[]): Promise<void> {
    const wanted = new Map(
      servers.filter(({ isOn }) => isOn).map((server) => [server.id, reachKey(server)]),
    );
    const old = [...this.#open].filter(([id, { key }]) => wanted.get(id) !== key);
    for (const [id] of old) this.#open.delete(id);
    await Promise.allSettled(old.map(([, server]) => server.close()));
  }

  #connected(server: McpServer): OpenServer {
    const open = this.#open.get(server.id);
    if (open !== undefined) return open;
    const forget = () => {
      if (this.#open.get(server.id) === opened) this.#open.delete(server.id);
    };
    const opened = new OpenServer(server, this.options.cwd, forget);
    this.#open.set(server.id, opened);
    return opened;
  }

  #tool(
    name: string,
    named: ReadonlyMap<string, McpServer>,
    session: string | undefined,
  ): ScriptTool {
    const [namespace, server] = serverOf(name, named);
    const written = name.slice(namespace.length + 2);
    return {
      name: `${namespace}.${written}`,
      label: server.name,
      description: "",
      // The server checks its input itself.
      parameters: Type.Unknown(),
      // It gives the script a value that is not always text.
      outputSchema: Type.Unknown(),
      // The client has the `timeout` of the server.
      hasOwnLimit: true,
      execute: async (_id, input, signal = new AbortController().signal) => {
        if (!server.isOn) throw new Error(offReason(server));
        const open = this.#connected(server);
        const tool = findToolNamed(await open.tools(signal), written);
        if (tool === undefined)
          throw new Error(
            `${server.name} has no tool ${written}. api("${namespace}") returns its tools.`,
          );
        if (server.toolsOff.has(tool.name))
          throw new Error(
            `The user turned the tool ${tool.name} of ${server.name} off under ${SETTINGS}.`,
          );
        const result = await open.call(tool, input as Record<string, unknown>, signal, session);
        return toolResult(result, tool, server);
      },
    };
  }

  async #describe(
    global: DiscoveryGlobal,
    args: readonly unknown[],
    named: ReadonlyMap<string, McpServer>,
    ofCaller: readonly DiscoveryTool[],
    signal: AbortSignal,
  ): Promise<unknown> {
    const isOn = [...named].filter(([, server]) => server.isOn);
    if (global === "api" && args.length === 0) return listed(isOn, ofCaller);
    const names = [...named].map(([name, { name: alias }]) => ({ name, aliases: [alias] }));
    const asked = new Set(
      namedNamespaces({ tools: [], namespaces: names }, global, args).map(({ name }) => name),
    );
    const isOfCaller = args
      .flat()
      .every((arg) => typeof arg === "string" && findToolNamed(ofCaller, arg) !== undefined);
    // A search without a server goes through all of them.
    const wanted =
      isOfCaller || asked.size > 0 ? [...named].filter(([name]) => asked.has(name)) : isOn;
    const parts = await Promise.all(
      wanted.map(([name, server]) => this.#catalogOf(name, server, signal)),
    );
    const catalog: DiscoveryCatalog = {
      tools: [...ofCaller, ...parts.flatMap(({ tools }) => tools)],
      namespaces: parts.map(({ namespace }) => namespace),
    };
    const answer = discover(catalog, global, args);
    if (typeof answer !== "string") return answer;

    const pictures = answer.includes("Promise<string>") ? [PICTURES] : [];
    return [
      shortNames(answer, [...named.keys()]),
      ...pictures,
      ...parts.flatMap(({ remark }) =>
        remark === undefined ? [] : [`// ${remark.replaceAll("\n", " ")}`],
      ),
    ].join("\n");
  }

  async #catalogOf(name: string, server: McpServer, signal: AbortSignal): Promise<CatalogPart> {
    const about = { name, aliases: [server.name] };
    try {
      if (!server.isOn) throw new Error(offReason(server));
      const open = this.#connected(server);
      const tools = await open.tools(signal);
      const on = tools.filter((tool) => !server.toolsOff.has(tool.name));
      const off = tools.length - on.length;
      const instructions = [server.note, open.instructions].filter(Boolean).join("\n");
      return {
        namespace: { ...about, ...(instructions !== "" && { instructions }) },
        tools: on.map((tool) => shown(name, tool)),
        // Without it a model tells the user that the tool does not exist.
        ...(off > 0 && {
          remark: `The user turned ${off} of the tools of ${server.name} off under ${SETTINGS}.`,
        }),
      };
    } catch (error) {
      signal.throwIfAborted();
      return { namespace: about, tools: [], remark: (error as Error).message };
    }
  }
}

interface CatalogPart {
  readonly namespace: DiscoveryNamespace;
  readonly tools: readonly DiscoveryTool[];
  /** What the script must know, such as why there are no tools. */
  readonly remark?: string;
}

/** One server that connects at its first use. All scripts of the chat wait for the same connection. */
class OpenServer {
  readonly key: string;
  readonly #closed = new AbortController();
  #connection: Promise<Connection> | undefined;
  #tools: Promise<readonly ServerTool[]> | undefined;
  instructions: string | undefined;

  constructor(
    private readonly server: McpServer,
    private readonly cwd: string,
    /** Runs when the connection is lost, so that the next call makes a new one. */
    private readonly onLost: () => void,
  ) {
    this.key = reachKey(server);
  }

  async tools(signal: AbortSignal): Promise<readonly ServerTool[]> {
    return unlessAborted(() => (this.#tools ??= this.#listTools()), signal);
  }

  async call(
    tool: ServerTool,
    input: Record<string, unknown>,
    signal: AbortSignal,
    session: string | undefined,
  ): Promise<CallResult> {
    const { client } = await unlessAborted(() => this.#connect(), signal);
    try {
      if (this.server.isOfAgent !== true)
        return await client.callTool(tool.name, input, { signal });
      // `callTool` cannot send the session.
      const params = { name: tool.name, arguments: input, _meta: { [SESSION]: session } };
      return await client.request<CallResult>("tools/call", params, { signal });
    } catch (error) {
      signal.throwIfAborted();
      if (isLost(error, client)) this.#lose();
      throw await this.#failure(error);
    }
  }

  async close(): Promise<void> {
    this.#closed.abort(new Error(`${this.server.name} was closed.`));
    const connection = await this.#connection?.catch(() => undefined);
    await connection?.close();
  }

  /** A script can call several servers, so the reason has the name. */
  async #failure(error: unknown): Promise<Error> {
    if (error instanceof LoginNeededError) return error;
    const failure = await failureOf(error, this.server);
    if (failure instanceof LoginNeededError) return failure;
    return new Error(`${this.server.name} failed: ${failure.message}`);
  }

  #lose(): void {
    this.onLost();
    void this.close();
  }

  #connect(): Promise<Connection> {
    this.#connection ??= connect(this.server, { cwd: this.cwd, signal: this.#closed.signal }).then(
      (connection) => {
        const { client } = connection;
        this.instructions = client.instructions;
        client.onClose(this.onLost);
        client.onNotification("notifications/tools/list_changed", () => {
          this.#tools = undefined;
        });
        return connection;
      },
    );
    return this.#connection;
  }

  async #listTools(): Promise<readonly ServerTool[]> {
    try {
      const { client } = await this.#connect();
      const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
      const { onlyTools } = this.server;
      return tools.filter(({ name }) => onlyTools?.has(name) ?? true);
    } catch (error) {
      // The next call tries again: the user can log in or repair the server meanwhile.
      this.#lose();
      throw await this.#failure(error);
    }
  }
}

/** A server can forget the session of a connection that is still open. */
function isLost(error: unknown, client: McpClient): boolean {
  return (
    client.connectionState !== "connected" ||
    (error instanceof Error && error.name === "McpSessionExpiredError")
  );
}

/** A script that ends stops waiting, and the connection goes on for the next one. */
async function unlessAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([start(), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function reachKey({ reach }: McpServer): string {
  return JSON.stringify(reach);
}

function offReason({ name }: McpServer): string {
  return `${name} is off. The user can turn it on under ${SETTINGS}.`;
}

function serverOf(
  name: string,
  named: ReadonlyMap<string, McpServer>,
): readonly [string, McpServer] {
  const namespace = pendingNamespaceOf(name, [...named.keys()]);
  const server = namespace === undefined ? undefined : named.get(namespace);
  if (namespace === undefined || server === undefined)
    throw new Error(`No MCP server has the tool ${name}.`);
  return [namespace, server];
}

async function toolResult(
  result: CallResult,
  tool: ServerTool,
  server: McpServer,
): Promise<ToolResult<unknown>> {
  const content = toLlmContent(result);
  if (result.isError === true) {
    const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    throw new Error(await withoutSecrets(text || `${tool.name} failed`, server));
  }
  return { content, details: undefined, structuredContent: scriptValue(result, tool, content) };
}

/** The value that `api` promises, and the text of a tool without one. */
function scriptValue(
  { structuredContent }: CallResult,
  { outputSchema }: ServerTool,
  content: ReturnType<typeof toLlmContent>,
): NonNullable<ToolResult<unknown>["structuredContent"]> {
  if (outputSchema !== undefined && structuredContent !== undefined)
    return structuredContent as NonNullable<ToolResult<unknown>["structuredContent"]>;
  const texts = content.flatMap((block) => (block.type === "text" ? [block.text] : []));
  return texts.length === content.length
    ? texts.join("\n")
    : content.map((block) => ({ ...block }));
}

/** What `api` tells once about the tools without a type of their output. */
const PICTURES = "// A result with pictures is an array of blocks: image(block) shows a picture.";

function shown(namespace: string, tool: ServerTool): DiscoveryTool {
  return {
    namespace,
    name: `${namespace}__${tool.name}`,
    description: tool.description ?? tool.title ?? "",
    inputSchema: normalizeMcpInputSchema(tool.inputSchema),
    outputSchema: tool.outputSchema ?? { type: "string" },
  };
}

function listed(
  servers: readonly (readonly [string, McpServer])[],
  ofCaller: readonly DiscoveryTool[],
): string {
  const names = ofCaller.map(({ name }) => name).join(", ");
  const own = ofCaller.length === 0 ? [] : [`Tools of the agent, as tools.<name>(input): ${names}`];
  const lines =
    servers.length === 0
      ? [`No MCP server is on. The user can add one under ${SETTINGS}.`]
      : servers.map(([name, { note }]) => (note === "" ? name : `${name}: ${note}`));
  return [...lines, ...own].join("\n");
}

/** `tools.docs.find_page` in place of `tools.docs__find_page`, as the description writes it. */
function shortNames(text: string, namespaces: readonly string[]): string {
  return namespaces.reduce(
    (short, name) =>
      short.replaceAll(new RegExp(`\\btools\\.${name}__(?=[A-Za-z_$])`, "gu"), `tools.${name}.`),
    text,
  );
}
