import { join } from "node:path";
import { piAgentDir } from "./config.ts";
import { asRecord } from "./types.ts";
import { recordLinearUsage } from "./usage-log.ts";

/** Observe only GraphQL responses and dispatched MCP tool calls, never their arguments. */
export function usageFetch(options: {
  env: NodeJS.ProcessEnv;
  mcpUrl: string;
  identity: () => Promise<string | undefined>;
  probe?: (identity: string) => Promise<void>;
  fetchImpl?: typeof fetch;
}): typeof fetch {
  const directory = join(piAgentDir(options.env), "linear-usage");
  const source = options.env.LINEAR_USAGE_SOURCE ?? "linear-axi";
  const graphqlUrls = new Set([
    "https://api.linear.app/graphql",
    options.env.LINEAR_AXI_GRAPHQL_URL ?? "https://api.linear.app/graphql",
  ]);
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
    const response = await (options.fetchImpl ?? fetch)(input, init);
    if (graphql || tool) {
      const identity = await options.identity().catch(() => undefined);
      recordLinearUsage({
        source,
        path: graphql ? "graphql" : "mcp",
        ...(tool ? { tool } : {}),
        identity,
        headers: graphql ? response.headers : undefined,
        directory,
      });
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (tool && identity && options.probe && !signal?.aborted)
        await options.probe(identity).catch(() => {});
    }
    return response;
  };
}
