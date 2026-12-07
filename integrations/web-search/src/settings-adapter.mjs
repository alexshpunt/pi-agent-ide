// Settings adapter for Herdr Settings (Pierdr settings service contract v1, docs/settings-service in the pierdr
// repository).
//
// Only what the web_search tool reads on every call is offered. Today that is one value: `maxResults`, the number
// of results a search returns when the agent does not ask for a number. The rest of `websearch.json` is not offered:
//
// - Only Serper runs. `strategy`, `fallback`, `providerOrder` and the provider `priority` and `weight` fields are
//   accepted for migration and change nothing. `sourceTimeoutMs` and `aggregateDeadlineMs` belong to the
//   aggregation that no tool calls. Showing any of them would be a setting that does nothing.
// - Keys (`apiKey`, `catboxUserhash`) belong to the Account pages.
//
// Scope: global only. `loadWebsearchConfig` reads `<project>/.pi/websearch.json` INSTEAD of
// `<agent dir>/websearch.json` when the project has one; the two are never merged key by key, so a project value is
// not an override of a global one. Creating a project file from this page would also drop the provider entries of
// the global file (a Serper key stored there) for that project. The page therefore edits the global file, and says so
// when the project has a file of its own.
//
// `maxResults` is the only key this adapter writes, and it keeps every other key of the file. A file the reader
// accepts needs `providers` (or the fields of one provider): a file with only `maxResults` makes web_search fail with
// "No provider configuration found". A file created here therefore starts with `providers: []`, which behaves as
// the built-in default does, because only the Serper entry is used and none is needed when SERPER_API_KEY is set.
//
// The revision covers `maxResults` alone, so a key written by another adapter (a Serper key) is never a conflict.
//
// Plain data on purpose, no imports from `src/config.ts`: the host runs this file with plain Node. The test
// `test/settings-adapter.test.ts` checks the defaults and the accepted values against `loadWebsearchConfig`.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

const SCOPES = ["global"];
const DEFAULT_MAX_RESULTS = 10;
const MIN_RESULTS = 1;
const MAX_RESULTS = 20;
const FILE = "websearch.json";

const ROW = {
  id: "maxResults",
  label: "Results per search",
  description:
    "How many results a web search returns when the agent does not ask for a number. From 1 to 20.",
  type: "number",
  integer: true,
  min: MIN_RESULTS,
  max: MAX_RESULTS,
  step: 1,
  default: DEFAULT_MAX_RESULTS,
  scopes: SCOPES,
  reload: "live",
};

const DESCRIPTION = "Web searches run through Serper.";
const PROJECT_FILE_NOTE =
  "This project has its own .pi/websearch.json, which replaces the global file here, so these values do not apply in this project.";

/** @typedef {Record<string, unknown>} JsonObject */
/**
 * The host's `JsonStore` (shared lock, atomic replace, unknown keys kept).
 * @typedef {object} Store
 * @property {() => Promise<{ exists: boolean, object: JsonObject }>} read
 * @property {(expected: string | undefined, mutate: (object: JsonObject) => void) => Promise<{ revision: string }>} update
 */
/**
 * What the host hands every adapter call. An older host lacks `JsonStore`.
 * @typedef {object} Context
 * @property {string} agentDir
 * @property {string} [projectRoot]
 * @property {new (file: string) => Store} [JsonStore]
 * @property {new (code: string, message: string, details?: JsonObject) => Error} [SettingsError]
 */

/** @param {unknown} value @returns {value is JsonObject} */
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * @param {Context} ctx
 * @param {string} code
 * @param {string} message
 * @param {JsonObject} [details]
 * @returns {never}
 */
const fail = (ctx, code, message, details) => {
  const Error_ = ctx.SettingsError;
  if (!Error_) throw Object.assign(new Error(message), { code });
  throw new Error_(code, message, details);
};

/**
 * An opaque revision of the one value this adapter owns.
 * @param {unknown} value
 */
const revisionOf = (value) =>
  "r1:" +
  createHash("sha256")
    .update(JSON.stringify(value ?? null))
    .digest("hex")
    .slice(0, 24);

/** @param {Context} ctx */
const storeFor = (ctx) => {
  if (typeof ctx.JsonStore !== "function") {
    // A host older than this adapter cannot give it the shared store; refuse instead of writing without the lock.
    throw Object.assign(new Error("The settings host is too old for this adapter."), {
      code: "ADAPTER_INCOMPATIBLE",
    });
  }
  return new ctx.JsonStore(path.join(ctx.agentDir, FILE));
};

/**
 * `loadWebsearchConfig` refuses a `providers` that is not an array; so must an edit, which would hide the cause.
 * @param {Context} ctx
 * @param {JsonObject} object
 */
function checkShape(ctx, object) {
  if ("providers" in object && !Array.isArray(object.providers)) {
    fail(
      ctx,
      "STORE_INVALID",
      "websearch.json has a providers value that is not a list; fix it first. Nothing was changed.",
    );
  }
}

/**
 * What the reader uses when the file has no valid `maxResults`: the largest provider limit, at least the default.
 * Without a file it is the default.
 * @param {JsonObject} object
 */
function derivedDefault(object) {
  const limits = Array.isArray(object.providers)
    ? object.providers.map((entry) =>
        isObject(entry) && typeof entry.maxResults === "number" && Number.isFinite(entry.maxResults)
          ? entry.maxResults
          : 0,
      )
    : [0];
  return Math.max(...limits, DEFAULT_MAX_RESULTS);
}

/**
 * A file with none of these makes the reader fail with "No provider configuration found".
 * @param {JsonObject} object
 */
const needsProviders = (object) =>
  !("providers" in object) &&
  object.provider === undefined &&
  object.strategy === undefined &&
  object.fallback === undefined;

export const adapter = {
  contract: 1,

  /** @param {Context} [ctx] */
  schema(ctx) {
    const own =
      Boolean(ctx?.projectRoot) && existsSync(path.join(String(ctx?.projectRoot), ".pi", FILE));
    return {
      version: 1,
      extension: {
        id: "pi-web-search",
        title: "Web Search",
        description: own ? `${DESCRIPTION} ${PROJECT_FILE_NOTE}` : DESCRIPTION,
        storage: "websearch.json in the agent folder",
      },
      scopes: SCOPES,
      sections: [{ id: "results", title: "Results", rows: [ROW] }],
    };
  },

  /** @param {Context} ctx */
  async read(ctx) {
    const { object } = await storeFor(ctx).read();
    const saved = object.maxResults;
    const revision = revisionOf(saved);
    if ("maxResults" in object && typeof saved === "number" && Number.isFinite(saved)) {
      // Out of range is something `loadWebsearchConfig` rejects, so the tool fails until it is fixed; show it as saved.
      return {
        revision,
        values: { maxResults: { value: saved, origin: "global", overridden: true } },
      };
    }
    const note =
      "maxResults" in object
        ? { note: "The saved value is not a number, so the search ignores it." }
        : {};
    return {
      revision,
      values: {
        maxResults: {
          value: derivedDefault(object),
          origin: "default",
          overridden: "maxResults" in object,
          ...note,
        },
      },
    };
  },

  /**
   * @param {Context} ctx
   * @param {{ value: number, expectedRevision: string }} params
   */
  async set(ctx, { value, expectedRevision }) {
    return write(ctx, expectedRevision, (object) => {
      if (needsProviders(object)) object.providers = [];
      object.maxResults = value;
    });
  },

  /**
   * @param {Context} ctx
   * @param {{ expectedRevision: string }} params
   */
  async reset(ctx, { expectedRevision }) {
    const store = storeFor(ctx);
    const { object, exists } = await store.read();
    if (!exists || !("maxResults" in object)) {
      // Nothing to remove: do not create the file or touch it.
      const currentRevision = revisionOf(object.maxResults);
      if (currentRevision !== expectedRevision) {
        fail(ctx, "STALE_REVISION", "The settings changed since they were read.", {
          currentRevision,
        });
      }
      return { revision: currentRevision };
    }
    return write(ctx, expectedRevision, (current) => {
      delete current.maxResults;
    });
  },

  /**
   * @param {Context} ctx
   * @param {{ expectedRevision: string }} params
   */
  async resetSection(ctx, { expectedRevision }) {
    return adapter.reset(ctx, { expectedRevision });
  },
};

/**
 * Change the file under its lock; the revision of `maxResults` is compared inside the update.
 * @param {Context} ctx
 * @param {string} expectedRevision
 * @param {(object: JsonObject) => void} change
 */
async function write(ctx, expectedRevision, change) {
  /** @type {string | undefined} */
  let revision;
  await storeFor(ctx).update(undefined, (object) => {
    checkShape(ctx, object);
    const currentRevision = revisionOf(object.maxResults);
    if (currentRevision !== expectedRevision) {
      fail(ctx, "STALE_REVISION", "The settings changed since they were read.", {
        currentRevision,
      });
    }
    change(object);
    revision = revisionOf(object.maxResults);
  });
  return { revision };
}

export default adapter;
