import type { McpHttpServerConfig } from "@earendil-works/pi-mcp";
import {
  completeMcpSignIn,
  listenForLoopbackSignIn,
  type OAuthChallenge,
  startMcpSignIn,
  waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";

import { CLIENT_NAME, failureOf, oauthSettings } from "./connection.ts";
import { PendingLogin } from "./login-store.ts";
import type { McpServer } from "./server-list.ts";

export interface LogInOptions {
  /** What the server said when it refused the connection. */
  readonly challenge?: OAuthChallenge | undefined;
  readonly signal: AbortSignal;
  /** Gets the page for the browser. It does not run when the old login could be renewed. */
  readonly onPage: (url: string) => void;
}

/** Logs in to a server with an address. The browser comes back to a port of this computer. */
export async function logIn(
  server: McpServer,
  config: McpHttpServerConfig,
  { challenge, signal, onPage }: LogInOptions,
): Promise<void> {
  const store = new PendingLogin(server.login);
  const settings = oauthSettings(config);
  try {
    const { callback, redirectUrl } = await listenForLoopbackSignIn({
      serverUrl: config.url,
      store,
      settings,
    });
    try {
      const options = {
        serverUrl: config.url,
        store,
        settings,
        clientName: CLIENT_NAME,
        redirectUrl,
        signal,
        ...(challenge !== undefined && { challenge }),
      };
      const authorization = await startMcpSignIn(options);
      if (authorization.kind === "authorized") return;
      onPage(authorization.authorizationUrl);
      const response = await waitForLoopbackSignIn({ callback, authorization, signal });
      await completeMcpSignIn({ ...options, authorization, response });
      signal.throwIfAborted();
      await store.keep();
    } finally {
      await callback.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    throw await failureOf(error, server);
  } finally {
    await store.settled();
  }
}
