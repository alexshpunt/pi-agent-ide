import type { McpServer } from "./server-list.ts";

/** A shorter value, such as `true`, is no secret, and without it a text loses its words. */
const SHORTEST = 6;
/** A shorter part of a path is a word such as `server`, and an error needs its words. */
const SHORTEST_IN_PATH = 12;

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
  const { href, pathname, search, searchParams, password } = new URL(url);
  return [
    ...Object.values(headers),
    // Some services put the key into the path, and a page about an error repeats the path.
    ...[url, href, pathname, search, password, ...searchParams.values()],
    ...pathname.split("/").filter(({ length }) => length >= SHORTEST_IN_PATH),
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
