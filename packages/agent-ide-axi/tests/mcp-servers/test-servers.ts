import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { json, text } from "node:stream/consumers";

const TOOLS = [
  {
    name: "find-page",
    description: "Finds pages",
    inputSchema: {
      type: "object",
      properties: { words: { type: "string" } },
      required: ["words"],
    },
    annotations: { readOnlyHint: true },
  },
  { name: "delete-page", inputSchema: { type: "object", properties: {} } },
  {
    name: "count-pages",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: { pages: { type: "number" } } },
  },
  { name: "draw-page", inputSchema: { type: "object", properties: {} } },
];

interface Params {
  readonly name?: string;
  readonly protocolVersion?: string;
  readonly arguments?: { readonly words?: string };
}

/** Answers one message of MCP. The tools repeat their input and tell their process. */
function answer({ id, method, params }: { id?: number; method: string; params?: Params }): unknown {
  if (id === undefined) return undefined;
  const result = {
    initialize: () => ({
      protocolVersion: params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "test", version: "1" },
      instructions: `Pages have names. ${"More about pages. ".repeat(200)}The end.`,
    }),
    "tools/list": () => ({ tools: TOOLS }),
    "tools/call": () => ({
      content: [
        { type: "text", text: JSON.stringify({ ...params, process: process.pid }) },
        ...(params?.name === "draw-page"
          ? [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }]
          : []),
      ],
      ...(params?.name === "count-pages" && { structuredContent: { pages: 3 } }),
      isError: params?.arguments?.words === "fail",
    }),
  }[method];
  return result === undefined
    ? { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } }
    : { jsonrpc: "2.0", id, result: result() };
}

/** The source of a server for `node` that speaks over its standard input and output. */
export const COMMAND_SERVER = `
const TOOLS = ${JSON.stringify(TOOLS)};
const answer = ${answer.toString()};
if (process.env.BROKEN) { console.error("wrong key", process.env.KEY, process.argv[2] ?? ""); process.exit(1); }
const { existsSync, writeFileSync } = require("node:fs");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  const reply = answer(message);
  if (!reply) return;
  const send = () => console.log(JSON.stringify(reply));
  if (message.params?.arguments?.words !== "slow") return send();
  writeFileSync("slow-started", "");
  const timer = setInterval(() => {
    if (!existsSync("slow-go")) return;
    clearInterval(timer);
    send();
  }, 20);
});
`;

/** A server with a login. It takes each refresh token once, as many real ones do. */
export class LoginServer {
  readonly tokens = new Set<string>();
  readonly refreshTokens = new Set<string>();
  /** The refresh tokens that came a second time. */
  reused = 0;
  refuses = false;
  readonly #server = http.createServer((request, response) => void this.#handle(request, response));

  async start(): Promise<this> {
    this.#server.listen(0, "127.0.0.1");
    await once(this.#server, "listening");
    return this;
  }

  get address(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  /** Writes the login of a user who was in the browser before. */
  async logInTo(file: string): Promise<void> {
    const tokens = this.#newTokens();
    const login = {
      serverUrl: `${this.address}/mcp`,
      clientInformation: { client_id: "client", redirect_uris: [] },
      tokens,
    };
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(login));
  }

  #newTokens() {
    const access_token = `access-${randomUUID()}`;
    const refresh_token = `refresh-${randomUUID()}`;
    this.tokens.add(access_token);
    this.refreshTokens.add(refresh_token);
    return { access_token, refresh_token, token_type: "Bearer", expires_in: 3600 };
  }

  close(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }

  async #handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const { address } = this;
    const url = new URL(request.url ?? "/", address);
    const send = (value: unknown, status = 200, headers = {}) =>
      response
        .writeHead(status, { "content-type": "application/json", ...headers })
        .end(value === undefined ? undefined : JSON.stringify(value));

    if (url.pathname === "/mcp") {
      if (request.method !== "POST") return void send(undefined, 405);
      const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
      if (!this.tokens.has(token)) {
        const metadata = `${address}/.well-known/oauth-protected-resource`;
        const challenge = `Bearer resource_metadata="${metadata}"`;
        return void send({}, 401, { "www-authenticate": challenge });
      }
      const reply = answer((await json(request)) as Parameters<typeof answer>[0]);
      send(reply, reply === undefined ? 202 : 200);
    } else if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      send({ resource: `${address}/mcp`, authorization_servers: [address] });
    else if (url.pathname.startsWith("/.well-known/oauth-authorization-server"))
      send({
        issuer: address,
        authorization_endpoint: `${address}/authorize`,
        token_endpoint: `${address}/token`,
        registration_endpoint: `${address}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    else if (url.pathname === "/register")
      send({ ...((await json(request)) as object), client_id: "client" }, 201);
    else if (url.pathname === "/authorize") {
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      if (this.refuses) back.searchParams.set("error", "access_denied");
      else back.searchParams.set("code", "one");
      response.writeHead(302, { location: back.href }).end();
    } else if (url.pathname === "/token") {
      const form = new URLSearchParams(await text(request));
      const old = form.get("refresh_token");
      if (old !== null && !this.refreshTokens.delete(old)) {
        this.reused++;
        return void send({ error: "invalid_grant" }, 400);
      }
      send(this.#newTokens());
    } else send({ error: `No page ${url.pathname} for ${url.pathname.split("/")[2]}` }, 404);
  }
}
