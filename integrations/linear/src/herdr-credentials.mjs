/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-argument, typescript/no-unsafe-return -- plain-JavaScript adapter loaded by the host with bare Node: its context object and AXI's JSON replies are untyped by design (the host validates every result against the contract) */
// Herdr Account adapter for the Linear extension's named connections (contract A1, `herdrCredentials` in package.json).
// Normative contract: pierdr docs/settings-service/account-extensions.md. The host (pierdr settings-host) loads this file on
// the machine that owns the Pi and calls it for `account.extensions.*`.
//
// Linear's named connections already have a complete writer: the AXI command line (lock, private files, identity check,
// default handling). This adapter never opens a connection file. It runs `linear-axi auth ...` the way the extension does
// (src/auth-process.ts) and maps the result to the contract.
//
//  - Slot `connections` (kind "connections"). Every connection has a UUID chosen by AXI, never derived from a key or a
//    workspace: one Linear user can hold several keys. Adding never changes another connection or the default.
//  - Method `personal-key`: one read-only `viewer` query checks the key before anything is saved.
//  - Method `browser`: Linear sign-in (own-app OAuth when a client is configured, otherwise Linear's MCP OAuth). `start`
//    runs `auth login`, which listens on a loopback address for the browser's return; the person may also paste the
//    callback address (a browser on another device cannot reach the listener). Cancelling stops the login and removes its
//    pending record.
//  - Remove always passes the connection ID: AXI's `logout` WITHOUT an ID removes the shared default connection.
//  - Secrets (a key, a callback address with its code) reach AXI only through stdin and are never part of an error.
//  - The backend is the global `<agentDir>/linear.json` `axiPath` or the installed @nikolauska/linear-axi. A project's
//    `.pi/linear.json` is deliberately NOT honoured: this adapter feeds credentials to the program, and a repository must
//    not be able to choose it.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NODE_SCRIPT, backendCli } from "./backend.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMMAND_TIMEOUT_MS = 30_000;
const LOGIN_TIMEOUT_MS = 300_000; // AXI's own maximum for a listening login
const STOP_GRACE_MS = 3_000;

// Same format as the host's JsonStore revisions ("r1:" + 24 hex), computed here so the adapter imports nothing from the host.
const revisionOf = (text) => "r1:" + createHash("sha256").update(text).digest("hex").slice(0, 24);

// --- the backend ---------------------------------------------------------------------------------------------------

function backend(ctx) {
  const { SettingsError } = ctx;
  let configured;
  try {
    const config = JSON.parse(readFileSync(path.join(ctx.agentDir, "linear.json"), "utf8"));
    if (typeof config?.axiPath === "string" && config.axiPath.trim()) {
      configured =
        path.isAbsolute(config.axiPath) || config.axiPath === "linear-axi"
          ? config.axiPath
          : path.resolve(ctx.agentDir, config.axiPath);
    }
  } catch (error) {
    if (error?.code !== "ENOENT")
      throw new SettingsError(
        "ADAPTER_ERROR",
        "The Linear backend setting (linear.json) cannot be read.",
      );
  }
  let executable = configured;
  if (!executable) {
    let directory;
    try {
      directory = path.dirname(
        createRequire(import.meta.url).resolve("@nikolauska/linear-axi/package.json"),
      );
    } catch {
      directory = path.join(path.dirname(HERE), "packages", "linear-axi");
    }
    const cli = backendCli(directory);
    if (existsSync(cli)) executable = cli;
  }
  if (!executable)
    throw new SettingsError(
      "EXTENSION_UNAVAILABLE",
      "The Linear command line is not installed on this machine.",
    );
  return NODE_SCRIPT.test(executable)
    ? { command: process.execPath, prefix: [executable] }
    : { command: executable, prefix: [] };
}

function environment(ctx, connectionId) {
  const env = { ...process.env, PI_CODING_AGENT_DIR: ctx.agentDir };
  delete env.LINEAR_AXI_AUTH_EPOCH;
  delete env.LINEAR_AXI_CONNECTION_ID;
  if (connectionId) env.LINEAR_AXI_CONNECTION_ID = connectionId;
  return env;
}

/** AXI codes we translate, with the field they speak about when a value was refused. Only codes are used, never AXI's text. */
function mapped(ctx, text, field) {
  const { SettingsError } = ctx;
  const axiCode = text.match(/LINEAR_(?:AUTH|OAUTH)_[A-Z_]+/u)?.[0];
  const details = axiCode ? { axiCode } : undefined;
  const known = [
    [
      /LINEAR_AUTH_INVALID_CREDENTIAL/u,
      "CREDENTIAL_REJECTED",
      "Linear rejected the key; nothing was saved.",
      { reason: "invalid" },
    ],
    [
      /LINEAR_AUTH_IDENTITY_(?:TIMEOUT|CONNECTION_FAILED|UNAVAILABLE)/u,
      "VALIDATION_UNAVAILABLE",
      "Linear could not be reached to check the credential; nothing was saved.",
    ],
    [
      /LINEAR_AUTH_MCP_LOGIN_FAILED/u,
      "VALIDATION_UNAVAILABLE",
      "Linear's sign-in service could not be reached; nothing was saved.",
    ],
    [
      /LINEAR_AUTH_NAME_EXISTS/u,
      "NAME_EXISTS",
      "A connection with that name already exists; nothing was saved.",
    ],
    [
      /LINEAR_AUTH_STORE_UNSAFE/u,
      "STORE_UNSAFE",
      "The Linear connection store has unsafe permissions; nothing was changed.",
    ],
    [
      /LINEAR_AUTH_(?:STORE_INVALID|STORE_FULL)/u,
      "STORE_INVALID",
      "The Linear connection store cannot be used; nothing was changed.",
    ],
    [
      /LINEAR_AUTH_BUSY/u,
      "LOCKED",
      "Another process is changing the Linear connections; try again.",
    ],
    [/LINEAR_AUTH_CONNECTION_REMOVED/u, "CONNECTION_NOT_FOUND", "No connection with that ID."],
    [
      /LINEAR_AUTH_CONSENT_DENIED/u,
      "CREDENTIAL_REJECTED",
      "Linear did not authorize the sign-in; nothing was saved.",
      { reason: "denied" },
    ],
    [
      /LINEAR_AUTH_(?:CALLBACK_TIMEOUT|LOGIN_EXPIRED)/u,
      "CREDENTIAL_REJECTED",
      "The sign-in took too long and expired; nothing was saved.",
      { reason: "expired" },
    ],
    [
      /LINEAR_AUTH_(?:STATE_MISMATCH|NO_PENDING_LOGIN)/u,
      "CREDENTIAL_REJECTED",
      "That callback address does not belong to this sign-in; nothing was saved.",
      { reason: "mismatch" },
    ],
    [
      /LINEAR_AUTH_(?:EXCHANGE_FAILED|INVALID_RESPONSE)/u,
      "CREDENTIAL_REJECTED",
      "Linear did not complete the sign-in; nothing was saved.",
      { reason: "exchange-failed" },
    ],
    [/LINEAR_AUTH_CANCELLED/u, "CANCELLED", "The sign-in was cancelled."],
    [
      /LINEAR_OAUTH_CLIENT_NOT_CONFIGURED/u,
      "METHOD_UNAVAILABLE",
      "No Linear OAuth app is configured on this machine.",
    ],
    [
      /LINEAR_AUTH_INPUT_INVALID/u,
      "INVALID_VALUE",
      "A value was not accepted by Linear's command line.",
      field ? { fieldId: field, reason: "format" } : undefined,
    ],
    [
      /LINEAR_AXI_NOT_FOUND/u,
      "EXTENSION_UNAVAILABLE",
      "The Linear command line is not installed on this machine.",
    ],
  ].find(([pattern]) => pattern.test(text));
  if (known) return new SettingsError(known[1], known[2], Object.assign({}, known[3], details));
  return new SettingsError("ADAPTER_ERROR", "Linear's connection command failed.", details);
}

/**
 * Run `linear-axi auth <args> --json` once. Resolves with the last JSON line it printed. A secret goes in `input`
 * (stdin) only. `signal` kills the child.
 */
function run(
  ctx,
  args,
  { input, connectionId, signal, field, timeoutMs = COMMAND_TIMEOUT_MS } = {},
) {
  const { SettingsError } = ctx;
  const { command, prefix } = backend(ctx);
  return new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(new SettingsError("CANCELLED", "The operation was cancelled."));
    const child = spawn(command, [...prefix, "auth", ...args, "--json"], {
      env: environment(ctx, connectionId),
      cwd: ctx.home,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "",
      err = "",
      settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };
    const onAbort = () => {
      child.kill("SIGTERM");
      finish(reject, new SettingsError("CANCELLED", "The operation was cancelled."));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(
        reject,
        new SettingsError("TIMEOUT", "Linear's connection command did not finish in time."),
      );
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", () =>
      finish(
        reject,
        new SettingsError("EXTENSION_UNAVAILABLE", "The Linear command line could not be started."),
      ),
    );
    child.stdin.on("error", () => {}); // a child that exits early must not crash the host with EPIPE
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
    child.on("close", (code) => {
      if (code !== 0) return finish(reject, mapped(ctx, out + err, field));
      try {
        finish(resolve, JSON.parse(out.split("\n").findLast(Boolean) ?? "null"));
      } catch {
        finish(
          reject,
          new SettingsError(
            "ADAPTER_ERROR",
            "Linear's connection command answered something unexpected.",
          ),
        );
      }
    });
  });
}

// --- the store, read-only ------------------------------------------------------------------------------------------

const catalogFile = (ctx) =>
  path.join(ctx.agentDir, "config", "linear-axi", "connection.json.profiles.json");

/**
 * What a client's decisions depend on: which connections exist, their names and the default. A pending sign-in and AXI's
 * own epoch change on every save, so they are left out: a begun sign-in must not make its own submit stale.
 */
function revisionNow(ctx) {
  const { SettingsError } = ctx;
  // The same key order as the parsed one below: the revision is a hash of the serialized text.
  let catalog = { defaultConnectionId: null, connections: [] };
  try {
    const parsed = JSON.parse(readFileSync(catalogFile(ctx), "utf8"));
    catalog = {
      defaultConnectionId: parsed?.defaultConnectionId ?? null,
      connections: (Array.isArray(parsed?.connections) ? parsed.connections : [])
        .map((row) => ({ id: row?.id, name: row?.name, method: row?.method }))
        .sort((a, b) => String(a.id).localeCompare(String(b.id))),
    };
  } catch (error) {
    if (error?.code !== "ENOENT")
      throw new SettingsError("STORE_INVALID", "The Linear connection catalog cannot be read.", {
        code: error?.code,
      });
  }
  return revisionOf(JSON.stringify(catalog));
}

function ensureRevision(ctx, expected) {
  const current = revisionNow(ctx);
  if (current !== expected)
    throw new ctx.SettingsError(
      "STALE_REVISION",
      "The Linear connections changed since they were listed.",
      { currentRevision: current },
    );
}

const STATES = new Set(["connected", "expired", "error", "signed-out"]);
function connectionRow(row, defaultId) {
  const identity = row.identity ?? {};
  const workspace = identity.workspace ?? identity.organization;
  const capabilities = Object.fromEntries(
    Object.entries(row.capabilities ?? {}).filter(([, value]) => typeof value === "boolean"),
  );
  return {
    connectionId: row.connectionId,
    name: String(row.name ?? row.connectionId).slice(0, 120),
    ...(row.method ? { method: String(row.method) } : {}),
    state: STATES.has(row.state) ? row.state : "error",
    default: defaultId === row.connectionId,
    ...(identity.name
      ? {
          identity: {
            name: String(identity.name),
            ...(identity.email ? { email: String(identity.email) } : {}),
            ...(workspace
              ? {
                  workspace: Object.fromEntries(
                    ["id", "slug", "name"]
                      .filter((key) => typeof workspace[key] === "string")
                      .map((key) => [key, workspace[key]]),
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(Array.isArray(row.scopes)
      ? { scopes: row.scopes.filter((item) => typeof item === "string") }
      : {}),
    capabilities,
  };
}

// --- browser sign-in -----------------------------------------------------------------------------------------------

const LOOPBACK = "loopback"; // the callback port is machine-wide, not per agent directory
const listeners = new Map(); // LOOPBACK -> promise that settles when the running login listener has exited

function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => {
    d.resolve = resolve;
    d.reject = reject;
  });
  d.promise.catch(() => {}); // a rejection nobody awaits yet is not an unhandled one
  return d;
}

/**
 * `auth login` with its loopback listener. `started` resolves at the authorization event. `done` settles once, with the
 * connection's status: from the listener, or from `done.resolve` when the person pastes the callback address instead.
 */
function listeningLogin(ctx, { name, signal }) {
  const { SettingsError } = ctx;
  const { command, prefix } = backend(ctx);
  const args = [
    "login",
    "--timeout",
    String(LOGIN_TIMEOUT_MS),
    ...(name ? [`--name=${name}`] : []),
  ];
  const child = spawn(command, [...prefix, "auth", ...args, "--json"], {
    env: environment(ctx),
    cwd: ctx.home,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const started = deferred();
  const done = deferred();
  let buffer = "",
    transcript = "",
    err = "",
    announced = false; // the transcript is only ever searched for AXI's error codes
  const exited = new Promise((resolve) => child.on("close", resolve));
  listeners.set(LOOPBACK, exited);
  void exited.then(() => {
    if (listeners.get(LOOPBACK) === exited) listeners.delete(LOOPBACK);
  });
  const stop = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM"); // AXI cancels its pending login on SIGTERM
    const hard = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
    void exited.then(() => clearTimeout(hard));
  };
  const onAbort = () => {
    stop();
    const cancelled = new SettingsError("CANCELLED", "The sign-in was cancelled.");
    started.reject(cancelled);
    done.reject(cancelled);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  child.stderr.on("data", (chunk) => {
    err += chunk;
  });
  child.stdout.on("data", (chunk) => {
    transcript += chunk;
    buffer += chunk;
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event?.event === "authorization" && typeof event.url === "string") {
        announced = true;
        started.resolve({ url: event.url });
      } else if (event?.event === "result") done.resolve(event);
    }
  });
  child.on("error", () => {
    const failure = new SettingsError(
      "EXTENSION_UNAVAILABLE",
      "The Linear command line could not be started.",
    );
    started.reject(failure);
    done.reject(failure);
  });
  child.on("close", () => {
    signal.removeEventListener("abort", onAbort);
    const failure = mapped(ctx, transcript + err);
    if (!announced)
      started.reject(
        Object.assign(failure, {
          listenerBusy: /LINEAR_AUTH_CALLBACK_BUSY/u.test(transcript + err),
        }),
      );
    done.reject(failure); // a no-op when the login already ended
  });
  return { started: started.promise, done, stop };
}

// --- the adapter ---------------------------------------------------------------------------------------------------

const definitions = [
  {
    id: "connections",
    label: "Linear connections",
    kind: "connections",
    description:
      "Named Linear logins. Each has an ID; sessions choose one by ID, and one can be the default for new sessions.",
    store: {
      scope: "agent-dir",
      location: "<agentDir>/config/linear-axi/connection.json.*",
      note: "Written only by the Linear command line; never edited as a file.",
    },
    methods: [
      {
        id: "personal-key",
        label: "Personal API key",
        kind: "secret",
        adds: "connection",
        description:
          "Create a key in Linear (Settings, Account, Security & access) and paste it here.",
        fields: [
          { id: "name", label: "Name", secret: false, required: false, maxLength: 120 },
          {
            id: "key",
            label: "Personal API key",
            secret: true,
            maxLength: 32768,
            pattern: "^[\\x21-\\x7e]+$",
          },
        ],
      },
      {
        id: "browser",
        label: "Sign in with Linear",
        kind: "browser",
        adds: "connection",
        description:
          "Authorize Pi in your browser. The address Linear returns to is opened on this machine; from another device, paste it back.",
        fields: [
          {
            id: "name",
            label: "Name",
            secret: false,
            required: false,
            stage: "begin",
            maxLength: 120,
          },
          {
            id: "callbackUrl",
            label: "Callback address",
            secret: true,
            required: false,
            maxLength: 8192,
            pattern: "^https?://\\S+$",
          },
        ],
      },
    ],
    validation: {
      mode: "free",
      description:
        "Linear is asked who the credential belongs to with one read-only query. It changes nothing and uses no paid quota.",
    },
    remove: { modes: ["forget", "revoke"] },
  },
];

export const adapter = {
  contract: 1,
  extension: { id: "pi-agent-linear", title: "Linear" },
  credentials: () => structuredClone(definitions),

  async state(ctx) {
    // List first: on a fresh home AXI creates its empty store while listing, and the revision must describe what is there afterwards.
    const listing = await run(ctx, ["list"]);
    const revision = revisionNow(ctx);
    const rows = Array.isArray(listing.connections) ? listing.connections : [];
    const defaultId = listing.defaultConnectionId ?? null;
    return {
      revision,
      state: {
        configured: rows.length > 0,
        validation: rows.length ? "verified" : "unverified",
        sources: [
          {
            id: "connections",
            kind: "connection",
            label: "Saved Linear connections",
            present: rows.length > 0,
            active: rows.length > 0,
            writable: true,
          },
        ],
      },
      connections: rows.map((row) => connectionRow(row, defaultId)),
    };
  },

  async start(ctx, { methodId, values, signal }) {
    const { SettingsError } = ctx;
    if (methodId !== "browser")
      throw new SettingsError("METHOD_UNAVAILABLE", "This sign-in method is not available.");
    const name = values?.name?.trim() || undefined;
    // A listener still shutting down from a superseded sign-in would hold the loopback port: wait for it briefly.
    const previous = listeners.get(LOOPBACK);
    if (previous)
      await Promise.race([
        previous,
        new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS + 500).unref()),
      ]);
    const login = listeningLogin(ctx, { name, signal });
    try {
      const { url } = await login.started;
      return { authorization: { url, manual: true, automatic: true }, login };
    } catch (error) {
      login.stop();
      // The loopback port is taken (another sign-in, another Pi): offer the same sign-in without a listener, paste only.
      if (!error?.listenerBusy) throw error;
    }
    const pending = await run(ctx, ["login", "--manual", ...(name ? [`--name=${name}`] : [])], {
      signal,
    });
    if (typeof pending?.url !== "string")
      throw new SettingsError(
        "ADAPTER_ERROR",
        "Linear's sign-in command answered something unexpected.",
      );
    return {
      authorization: { url: pending.url, manual: true, automatic: false },
      login: undefined,
    };
  },

  async commit(ctx, { methodId, values, expectedRevision, signal, session }) {
    const { SettingsError } = ctx;
    const verified = () => ({ result: "verified", checkedAt: new Date().toISOString() });
    if (methodId === "personal-key") {
      ensureRevision(ctx, expectedRevision);
      const added = await run(ctx, ["import"], {
        input: {
          type: "api-key",
          token: values.key,
          ...(values.name ? { name: values.name } : {}),
        },
        signal,
        field: "name",
      });
      return { replaced: false, connectionId: added.connectionId, validation: verified() };
    }
    if (methodId !== "browser")
      throw new SettingsError("METHOD_UNAVAILABLE", "This sign-in method is not available.");
    const login = session?.login;
    if (values.callbackUrl) {
      ensureRevision(ctx, expectedRevision);
      // A bad paste leaves the sign-in waiting: the listener (or another paste) may still complete it.
      const status = await run(ctx, ["finish"], {
        input: { callbackUrl: values.callbackUrl },
        signal,
        field: "callbackUrl",
      });
      login?.done.resolve(status); // also answers a submit that is still waiting for the listener
      login?.stop();
      return { replaced: false, connectionId: status.connectionId, validation: verified() };
    }
    if (!login)
      throw new SettingsError(
        "INVALID_VALUE",
        "This sign-in cannot return by itself on this machine; paste the callback address.",
        { fieldId: "callbackUrl", reason: "required" },
      );
    // Wait for the listener, or for the person to paste instead (that submit finishes the login and the listener ends).
    const result = await Promise.race([
      login.done.promise,
      new Promise((_, reject) =>
        signal.addEventListener(
          "abort",
          () => reject(new SettingsError("CANCELLED", "The sign-in was cancelled.")),
          { once: true },
        ),
      ),
    ]);
    login.stop();
    return { replaced: false, connectionId: result.connectionId, validation: verified() };
  },

  async remove(ctx, { connectionId, mode, expectedRevision }) {
    const { SettingsError } = ctx;
    ensureRevision(ctx, expectedRevision);
    const listing = await run(ctx, ["list"]);
    const row = (listing.connections ?? []).find((item) => item.connectionId === connectionId);
    if (!row)
      throw new SettingsError("CONNECTION_NOT_FOUND", "No Linear connection with that ID.", {
        connectionId,
      });
    // Refuse before changing anything: a revocation that cannot happen must not forget the connection.
    if (mode === "revoke" && !row.capabilities?.revoke)
      throw new SettingsError(
        "METHOD_UNAVAILABLE",
        "This connection cannot be revoked at Linear (a personal key can only be forgotten here); nothing was removed.",
        { connectionId, mode },
      );
    /** @type {string | null} */
    let remote = "not-attempted";
    if (mode === "revoke") {
      // `--forget-on-refusal`: the person asked to remove it; a refusal by Linear is reported but the grant is still forgotten.
      try {
        await run(ctx, ["revoke", "--forget-on-refusal"], { connectionId });
        remote = "revoked";
      } catch (error) {
        const code = error.details?.axiCode;
        remote =
          code === "LINEAR_AUTH_REVOKE_REFUSED"
            ? "failed"
            : code === "LINEAR_AUTH_REVOKE_UNKNOWN"
              ? "unknown"
              : null;
        if (remote === null) throw error;
      }
    }
    const stillListed = ((await run(ctx, ["list"])).connections ?? []).some(
      (item) => item.connectionId === connectionId,
    );
    if (stillListed) await run(ctx, ["logout"], { connectionId }); // always with the ID: an ID-less logout removes the shared default
    const after = await run(ctx, ["list"]);
    const defaultCleared =
      (listing.defaultConnectionId ?? null) === connectionId &&
      (after.defaultConnectionId ?? null) === null;
    return {
      removed: { kind: "connection", connectionId },
      remote,
      effects: {
        defaultCleared,
        otherSessionsMayLoseAccess: true,
        stillConfigured: (after.connections ?? []).length > 0,
        remainingSources: (after.connections ?? []).length ? ["connections"] : [],
      },
    };
  },
};
