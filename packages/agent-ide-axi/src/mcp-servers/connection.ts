import net from "node:net";
import path from "node:path";

import {
  McpAuthRequiredError,
  McpClient,
  type McpHttpServerConfig,
  type McpStdioServerConfig,
  type McpTransport,
  StdioTransport,
  StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import {
  createMcpAuthProvider,
  McpOAuthAuthorizationRequiredError,
  type McpOAuthSettings,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";

import { withoutSecrets } from "./secrets.ts";
import type { McpServer } from "./server-list.ts";

/** The name that the user sees on the page of a login. */
export const CLIENT_NAME = "Circus";
/** `npx` downloads a server at its first start, so the `timeout` of the user is only for calls. */
const CONNECT_LIMIT_MS = 60_000;
/** The last words of a command that ended tell why. */
const MAX_LAST_WORDS = 300;

/**
 * Node tries the addresses of a host one after the other and gives each only 250 ms. A server on
 * another continent needs almost as long, so on a busy computer it was never reached. `fetch` has no
 * option for it. 2 seconds are also enough when the first packet is lost and sent again.
 */
net.setDefaultAutoSelectFamilyAttemptTimeout(2000);

export interface ConnectOptions {
  /** The folder of a server with a command. */
  readonly cwd: string;
  readonly signal?: AbortSignal | undefined;
  /** What the server says about the login that it wants. */
  readonly onChallenge?: (challenge: OAuthChallenge) => void;
}

/** The user must log in to the server. */
export class LoginNeededError extends Error {
  constructor(name: string) {
    super(`${name} needs a login. The user can log in under Settings → MCP servers.`);
    this.name = "LoginNeededError";
  }
}

export interface Connection {
  readonly client: McpClient;
  close(): Promise<void>;
}

interface Reached {
  readonly transport: McpTransport;
  /** What a command wrote before it ended. */
  lastWords?(): string;
  /** Resolves when the new token of a refresh is in its file. */
  settled?(): Promise<void>;
}

/** Connects to a server. The message of an error has no secret, so a model can read it. */
export async function connect(server: McpServer, options: ConnectOptions): Promise<Connection> {
  const { signal } = options;
  signal?.throwIfAborted();
  const { transport, lastWords, settled } = reach(server, options);
  // Milliseconds, as Claude Code and OpenCode have it. In the settings of Pi it is seconds.
  const timeout = server.reach.kind === "invalid" ? undefined : server.reach.config.timeout;
  const client = new McpClient({
    name: CLIENT_NAME,
    version: "1.0.0",
    connectTimeoutMs: CONNECT_LIMIT_MS,
    ...(timeout !== undefined && { requestTimeoutMs: timeout }),
  });
  const close = async () => {
    await client.close();
    await settled?.();
  };
  const cancel = () => void close();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    await client.connect(transport);
    signal?.throwIfAborted();
    return { client, close };
  } catch (error) {
    await close();
    signal?.throwIfAborted();
    throw await failureOf(error, server, lastWords?.());
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function reach(server: McpServer, options: ConnectOptions): Reached {
  const { reach: entry } = server;
  if (entry.kind === "invalid") throw new Error(entry.error);
  return entry.kind === "stdio"
    ? reachCommand(entry.config, options)
    : reachAddress(server, entry.config, options);
}

function reachCommand(config: McpStdioServerConfig, { cwd }: ConnectOptions): Reached {
  const transport = new StdioTransport({
    command: config.command,
    cwd: path.resolve(cwd, config.cwd ?? "."),
    ...(config.args !== undefined && { args: config.args }),
    ...(config.env !== undefined && { env: config.env }),
  });
  return { transport, lastWords: () => transport.stderr };
}

function reachAddress(
  { login }: McpServer,
  config: McpHttpServerConfig,
  { onChallenge }: ConnectOptions,
): Reached {
  const { url, headers = {} } = config;
  // The user gave a key, so a login in the browser would not help.
  if (Object.keys(headers).some((name) => name.toLowerCase() === "authorization"))
    return { transport: new StreamableHttpTransport({ url, headers }) };
  const authProvider = createMcpAuthProvider({
    serverUrl: url,
    store: login,
    settings: () => oauthSettings(config),
    clientName: CLIENT_NAME,
    onChallenge: (challenge) => onChallenge?.(challenge),
  });
  return {
    transport: new StreamableHttpTransport({ url, headers, authProvider }),
    settled: () => authProvider.settled(),
  };
}

export function oauthSettings({ oauth }: McpHttpServerConfig): McpOAuthSettings {
  const { authServerMetadataUrl, ...settings } = oauth ?? {};
  return {
    ...settings,
    ...(authServerMetadataUrl !== undefined && {
      authServerMetadataUrl: new URL(authServerMetadataUrl),
    }),
  };
}

/** The error of a server as a model and the settings can show it. */
export async function failureOf(error: unknown, server: McpServer, lastWords = ""): Promise<Error> {
  if (error instanceof McpOAuthAuthorizationRequiredError) return new LoginNeededError(server.name);
  if (error instanceof McpAuthRequiredError)
    return new Error(`${server.name} refuses the Authorization header in its settings.`);
  const reason = await withoutSecrets(messageOf(error), server);
  // The cut comes last: the end of a secret would not be found.
  const words = (await withoutSecrets(lastWords, server)).trim().slice(-MAX_LAST_WORDS);
  return new Error([reason, words].filter(Boolean).join("\n"));
}

/** `fetch` tells only in the cause what went wrong. */
function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { cause } = error;
  if (!(cause instanceof Error)) return error.message;
  return `${error.message}: ${cause.message || (cause as NodeJS.ErrnoException).code}`;
}
