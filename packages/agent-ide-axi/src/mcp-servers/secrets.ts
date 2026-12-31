import type { McpServer } from "./server-list.ts";

/** A shorter value, such as `true`, is no secret, and without it a text loses its words. */
const SHORTEST = 6;

/** Takes the secrets of a server out of a text from it, such as an error that repeats a key. */
export async function withoutSecrets(text: string, server: McpServer): Promise<string> {
  const secrets = [...settingsOf(server), ...(await loginOf(server))]
    // The second word of `Bearer <token>` too.
    .flatMap((value) => [value, value.slice(value.indexOf(" ") + 1)])
    .filter((value) => value.length >= SHORTEST)
    .toSorted((one, other) => other.length - one.length);
  return secrets.reduce((safe, secret) => safe.replaceAll(secret, "…"), text);
}

function settingsOf({ reach }: McpServer): readonly string[] {
  if (reach.kind === "invalid") return [];
  if (reach.kind === "stdio") return Object.values(reach.config.env ?? {});
  const { url, headers = {}, oauth } = reach.config;
  return [
    ...Object.values(headers),
    ...new URL(url).searchParams.values(),
    ...(oauth?.clientSecret === undefined ? [] : [oauth.clientSecret]),
  ];
}

async function loginOf({ login }: McpServer): Promise<readonly string[]> {
  const state = await login.load();
  const values = [
    state?.tokens?.access_token,
    state?.tokens?.refresh_token,
    state?.clientInformation?.client_secret,
  ];
  return values.filter((value) => value !== undefined);
}
