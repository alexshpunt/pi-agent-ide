// Account → Extension keys adapter of Web Search: the Serper key and the Catbox user hash.
//
// Herdr Settings (the Pierdr settings host) loads this module through the "herdrCredentials" declaration in package.json
// and calls it to show, replace and remove the two credentials. Contract: pierdr docs/settings-service/account-extensions.md.
// The host runs it with Node's type stripping, outside Pi: use erasable TypeScript syntax only, and never import Pi's
// runtime or this extension's tools.
//
//  - Slots: `serper` (the key) and `catbox` (the optional account hash). Both live in <agentDir>/websearch.json.
//  - Writes go to the global file only, with the host's JsonStore rules (revision under a lock, atomic replace, every
//    other field kept, file mode kept). A project websearch.json may carry a key and is shown, but is never written:
//    a project file can be committed to a repository.
//  - "Which key is in effect" is answered by this extension's own loader, not by a copy of its rules: the real
//    `loadWebsearchConfig` and `serperCredentials` run with a SENTINEL environment (every variable that is set gets the
//    value `__ENV__<NAME>`). A key that comes out starting with the sentinel came from the environment; otherwise it
//    equals the global or the project key. No value of the real environment is read.
//  - Validation: Serper has no key check that is free (every call, even a failed search, can use credits) and every
//    Catbox request type uploads, deletes or edits something. Both are saved as "unverified"; a wrong key shows up as an
//    error on the first search. A field is rejected up front only when it cannot be a key (blank, inner whitespace,
//    control characters, too long).
import { readFileSync } from "node:fs";
import path from "node:path";

import { loadWebsearchConfig } from "./config.ts";
import { serperCredentials } from "./serper.ts";
import type { JsonObject, JsonValue, WebsearchConfig } from "./types.ts";

const SENTINEL = "__ENV__";
const EXTENSION_ID = "pi-web-search";

/** What the host hands to an adapter; the host's own JsonStore and SettingsError, so this file imports nothing from it. */
interface JsonStoreRead {
  exists: boolean;
  object: JsonObject;
  revision: string;
}
interface JsonStoreLike {
  read(): Promise<JsonStoreRead>;
  update(
    expectedRevision: string | undefined,
    mutate: (object: JsonObject) => void,
  ): Promise<unknown>;
}
type SettingsErrorConstructor = new (code: string, message: string, details?: JsonObject) => Error;
export interface AdapterContext {
  agentDir: string;
  projectRoot?: string;
  home: string;
  env: { observedIn: string; has(name: string): boolean };
  JsonStore: new (file: string) => JsonStoreLike;
  SettingsError: SettingsErrorConstructor;
}
type CredentialId = "serper" | "catbox";
interface Source {
  id: string;
  kind: string;
  label: string;
  present: boolean;
  active: boolean;
  writable: boolean;
  suffix?: string;
  detail?: string;
  observedIn?: string;
}
interface Slot {
  revision: string;
  state: {
    configured: boolean;
    validation: "unverified";
    effective?: string;
    sources: Source[];
    notes?: string[];
  };
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const suffixOf = (secret: string | undefined): string | undefined =>
  secret !== undefined && secret.length >= 16 ? secret.slice(-4) : undefined;
const stringOf = (value: JsonValue | undefined): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
const globalStore = (ctx: AdapterContext) =>
  new ctx.JsonStore(path.join(ctx.agentDir, "websearch.json"));
const projectFile = (ctx: AdapterContext) =>
  ctx.projectRoot === undefined ? undefined : path.join(ctx.projectRoot, ".pi", "websearch.json");

function readOptional(file: string | undefined): JsonObject | undefined {
  if (file === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The Serper entries of a websearch.json, in both of its shapes: one top-level provider, or a `providers` array. */
function entriesOf(raw: JsonObject | undefined): JsonObject[] {
  if (raw === undefined) return [];
  if (Array.isArray(raw.providers))
    return raw.providers.filter(
      (item): item is JsonObject => isObject(item) && item.provider === "serper",
    );
  return raw.provider === "serper" ? [raw] : [];
}
// serperCredentials() takes the first ENABLED Serper entry THAT HAS A KEY; the entry to write is that one, or else the first enabled one.
const hasKey = (entry: JsonObject) =>
  entry.enabled !== false && stringOf(entry.apiKey) !== undefined;
const keyEntry = (raw: JsonObject | undefined) => entriesOf(raw).find(hasKey);
const writeEntry = (raw: JsonObject) =>
  keyEntry(raw) ?? entriesOf(raw).find((entry) => entry.enabled !== false);
const keyOf = (raw: JsonObject | undefined) => stringOf(keyEntry(raw)?.apiKey);

/** Environment variable names that can carry a Serper key for these files' entries (README "Credentials"). */
function serperVariables(...raws: (JsonObject | undefined)[]): string[] {
  const names = new Set(["SERPER_API_KEY", "PI_AGENT_IDE_SEARCH_SERPER_API_KEY"]);
  for (const raw of raws)
    for (const entry of entriesOf(raw))
      if (typeof entry.id === "string")
        names.add(
          `PI_AGENT_IDE_SEARCH_${entry.id.replaceAll(/[^a-z0-9]/giu, "_").toUpperCase()}_API_KEY`,
        );
  return [...names];
}

async function loaded(
  ctx: AdapterContext,
  sentinel: Record<string, string>,
): Promise<WebsearchConfig | undefined> {
  // Without a project folder the loader must not look into a stray "<cwd>/.pi": point it at a folder that has none.
  const cwd = ctx.projectRoot ?? path.join(ctx.home, ".pierdr-no-project");
  const result = await loadWebsearchConfig({ cwd, agentDirectory: ctx.agentDir, env: sentinel });
  return result.ok ? result.config : undefined;
}

// A pasted key can only be wrong in ways that are visible without asking Serper: it is blank, it has a space in it, or it is not a key at all.
const NO_SPACE = "^\\S+$";
const method = (label: string, field: string, maxLength: number) => ({
  id: "key",
  label,
  kind: "secret",
  adds: "replace",
  fields: [{ id: field, label, secret: true, maxLength, pattern: NO_SPACE }],
});

const definitions = [
  {
    id: "serper",
    label: "Serper",
    description: "The key web_search and image_search send to Serper. Only Serper is ever asked.",
    kind: "key",
    store: {
      scope: "agent-dir",
      location: "<agentDir>/websearch.json",
      note: "A project's .pi/websearch.json can also carry a key; it is shown but never written.",
    },
    methods: [method("Serper API key", "key", 512)],
    validation: {
      mode: "none",
      description:
        "Serper has no key check that is free: every call, even a failed search, can use credits. The key is saved as unverified; a wrong key shows up as an error on the first search.",
    },
    remove: { modes: ["forget"] },
  },
  {
    id: "catbox",
    label: "Catbox",
    description:
      "Optional account hash for image_search by a local file: the upload goes to your Catbox account and is deleted after the search.",
    kind: "key",
    store: { scope: "agent-dir", location: "<agentDir>/websearch.json" },
    methods: [method("Catbox user hash", "userhash", 256)],
    validation: {
      mode: "none",
      description:
        "Every Catbox request type uploads, deletes or edits something, so the hash cannot be checked without a side effect. It is saved as unverified.",
    },
    remove: { modes: ["forget"] },
  },
];

const isCatbox = (credentialId: string) => credentialId === "catbox";

async function state(ctx: AdapterContext, credentialId: string): Promise<Slot> {
  const store = await globalStore(ctx).read();
  const project = readOptional(projectFile(ctx));
  const catbox = isCatbox(credentialId);
  const names = catbox ? ["CATBOX_USERHASH"] : serperVariables(store.object, project);
  const present = names.filter((name) => ctx.env.has(name));
  const sentinel = Object.fromEntries(present.map((name) => [name, `${SENTINEL}${name}`]));
  const config = await loaded(ctx, sentinel).catch(() => undefined);
  const globalValue = catbox ? stringOf(store.object.catboxUserhash) : keyOf(store.object);
  const projectValue = catbox ? stringOf(project?.catboxUserhash) : keyOf(project);
  let effective: string | undefined;
  if (config !== undefined) {
    let value: string | undefined;
    try {
      value = catbox ? config.catboxUserhash : serperCredentials(config, sentinel).apiKey;
    } catch {
      value = undefined;
    }
    if (value !== undefined) {
      if (value.startsWith(SENTINEL)) effective = "environment";
      else if (value === globalValue) effective = "global-file";
      else if (value === projectValue) effective = "project-file";
    }
  }
  const notes: string[] = [];
  if (
    !catbox &&
    entriesOf(store.object).some((entry) => entry.enabled === false) &&
    present.length > 0
  )
    notes.push("A disabled Serper entry does not turn Serper off while an environment key is set.");
  if (
    !catbox &&
    project !== undefined &&
    entriesOf(store.object).length > 0 &&
    entriesOf(project).length === 0
  )
    notes.push(
      "This project's websearch.json has no Serper entry, so a key from the global file is not used here.",
    );
  if (config === undefined && (store.exists || project !== undefined))
    notes.push(
      "websearch.json is not a valid Web Search configuration; web_search fails until it is fixed by hand.",
    );
  const suffix = catbox ? undefined : suffixOf(globalValue);
  const sources: Source[] = [
    {
      id: "environment",
      kind: "environment",
      label: names[0] ?? "",
      present: present.length > 0,
      active: effective === "environment",
      writable: false,
      observedIn: ctx.env.observedIn,
      ...((present.length > 1 || (present.length === 1 && present[0] !== names[0])) && {
        detail: `Set as ${present.join(", ")}.`,
      }),
    },
    {
      id: "global-file",
      kind: "file",
      label: "websearch.json in the agent directory",
      present: globalValue !== undefined,
      active: effective === "global-file",
      writable: true,
      ...(suffix !== undefined && { suffix }),
    },
    ...(ctx.projectRoot === undefined
      ? []
      : [
          {
            id: "project-file",
            kind: "project-file",
            label: "websearch.json in the project's .pi folder",
            present: projectValue !== undefined,
            active: effective === "project-file",
            writable: false,
            detail: "Edit the project's file by hand; the service never writes into a project.",
          },
        ]),
  ];
  return {
    revision: store.revision,
    state: {
      configured: effective !== undefined,
      validation: "unverified",
      ...(effective !== undefined && { effective }),
      sources,
      ...(notes.length > 0 && { notes }),
    },
  };
}

const hadGlobal = (slot: Slot) =>
  slot.state.sources.some((source) => source.id === "global-file" && source.present);

/** Put the key into the entry web_search would use; never change the shape of a file the user wrote by hand. */
function setSerperKey(
  object: JsonObject,
  key: string,
  SettingsError: SettingsErrorConstructor,
): void {
  const entries = entriesOf(object);
  const entry = writeEntry(object);
  if (entry !== undefined) {
    entry.apiKey = key;
    return;
  }
  if (entries.length > 0)
    throw new SettingsError(
      "STORE_INVALID",
      "Serper is disabled in websearch.json; enable it there first. Nothing was changed.",
    );
  if (Array.isArray(object.providers)) {
    object.providers.push({ provider: "serper", apiKey: key });
    return;
  }
  if (object.provider === undefined) {
    object.provider = "serper";
    object.apiKey = key;
    return;
  }
  throw new SettingsError(
    "STORE_INVALID",
    "websearch.json configures a single other provider; add Serper to it by hand. Nothing was changed.",
  );
}

/**
 * The hash is a top-level field. A websearch.json holding ONLY that field is rejected by the extension's loader
 * ("No provider configuration found") and would break web_search, so a fresh file gets a keyless Serper entry too.
 */
function setCatbox(object: JsonObject, userhash: string): void {
  if (
    object.provider === undefined &&
    !Array.isArray(object.providers) &&
    object.strategy === undefined &&
    object.fallback === undefined
  )
    object.provider = "serper";
  object.catboxUserhash = userhash;
}

export const adapter = {
  contract: 1,
  extension: { id: EXTENSION_ID, title: "Web Search" },
  credentials: () => structuredClone(definitions),
  state,

  async commit(
    ctx: AdapterContext,
    request: {
      credentialId: CredentialId;
      values: Record<string, string>;
      expectedRevision: string;
    },
  ) {
    const had = hadGlobal(await state(ctx, request.credentialId));
    const { values } = request;
    await globalStore(ctx).update(request.expectedRevision, (object) => {
      if (isCatbox(request.credentialId)) setCatbox(object, values.userhash ?? "");
      else setSerperKey(object, values.key ?? "", ctx.SettingsError);
    });
    return { replaced: had, validation: { result: "unverified" } };
  },

  async remove(
    ctx: AdapterContext,
    request: { credentialId: CredentialId; expectedRevision: string },
  ) {
    const had = hadGlobal(await state(ctx, request.credentialId));
    await globalStore(ctx).update(request.expectedRevision, (object) => {
      if (isCatbox(request.credentialId)) delete object.catboxUserhash;
      else {
        const entry = keyEntry(object);
        if (entry !== undefined) delete entry.apiKey;
      }
    });
    const after = await state(ctx, request.credentialId);
    const remaining = after.state.sources
      .filter((source) => source.present)
      .map((source) => source.id);
    return {
      removed: { kind: "key", present: had },
      remote: "not-attempted",
      effects: { stillConfigured: after.state.configured, remainingSources: remaining },
    };
  },
};

export default adapter;
