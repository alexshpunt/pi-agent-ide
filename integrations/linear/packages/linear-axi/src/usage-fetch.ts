import { join } from "node:path";
import { piAgentDir } from "./config.ts";
import { asRecord } from "./types.ts";
import { recordLinearUsage } from "./usage-log.ts";

/** Observe only GraphQL responses and dispatched MCP tool calls, never their arguments. */
export function usageFetch(options: {
  env: NodeJS.ProcessEnv;
  mcpUrl: string;
  identity: () => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
}): typeof fetch {
  const directory = join(piAgentDir(options.env), "linear-usage");
  const source = options.env.LINEAR_USAGE_SOURCE ?? "linear-axi";
  const graphqlUrls = new Set([
    "https://api.linear.app/graphql",
    options.env.LINEAR_AXI_GRAPHQL_URL ?? "https://api.linear.app/graphql",
  ]);
  let identityPromise: Promise<string | undefined> | undefined;
  return async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const graphql = graphqlUrls.has(url) && (init?.method ?? "GET").toUpperCase() === "POST";
    let tool: string | undefined;
    if (url === options.mcpUrl && typeof init?.body === "string") {
      try {
        const body = asRecord(JSON.parse(init.body));
        const params = asRecord(body?.params);
        if (body?.method === "tools/call" && typeof params?.name === "string") tool = params.name;
      } catch {
        // Unrecognized transport messages are not tool calls.
      }
    }
    // Resolve once before dispatch: identity lookup must not delay an applied mutation's response.
    const identity =
      graphql || tool
        ? await (identityPromise ??= options.identity().catch(() => undefined))
        : undefined;
    const response = await (options.fetchImpl ?? fetch)(input, init);
    if (graphql || tool) {
      recordLinearUsage({
        source,
        path: graphql ? "graphql" : "mcp",
        ...(tool ? { tool } : {}),
        identity,
        headers: graphql ? response.headers : undefined,
        directory,
      });
    }
    return response;
  };
}
