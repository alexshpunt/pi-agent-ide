import { createHash } from "node:crypto";
import { ResourceError } from "pi-agent-resource";
import type { FileObjectSnapshot } from "pi-agent-text-editor/api/plugin-protocol";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

import { remoteLocation, type SshTargetOs } from "./identity.ts";
import { sshNativePath } from "./native-path.ts";
// Static imports: a running Pi keeps the code it loaded. A lazy import after the checkout or
// package changes could pair a newer module with this one and the workers it already read.
import { runOwnedSshCommand } from "./owned-command.ts";
import { startSshProcess, type SshProcessChannel, type SshProcessContext } from "./ssh-channel.ts";
import { describeSshConnectionLoss, type SshConnectionLoss } from "./ssh-connection-loss.ts";
import { readSshFileStream } from "./ssh-file-stream.ts";
import { WindowsDeleteWorker } from "./ssh-windows-delete.ts";
import { SshFileWorkerPool } from "./ssh-file-worker.ts";
import {
  neutralDirectory,
  remotePython,
  sshWorkerBundle,
  targetOs,
  validateSshTarget,
  type SshCommand,
} from "./ssh-transport.ts";

/** One explicitly configured host alias. Authentication stays in the user's OpenSSH environment. */
export interface SshTarget {
  readonly id: string;
  readonly host: string;
  readonly workspace: string;
  readonly configFile?: string;
  /** Target operating system family; Linux when omitted. */
  readonly os?: SshTargetOs;
}

/** The expected Git entry and HEAD used to guard one index publication. */
export interface SshGitIndexWrite {
  readonly repositoryPath: string;
  readonly mode: string;
  readonly text: string;
  readonly expectedHead: string;
  readonly expectedIndexText: string;
  readonly expectedIndexMode: string;
  /** False expects no stage-zero entry, not an empty blob. */
  readonly expectedIndexExists?: boolean;
  readonly expectedWorktreeText?: string;
}
/** Cancellation and total transport deadline for one operation. */
export interface BackendOperationContext {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** A transport-safe failure. Never retains raw SSH diagnostics or configuration paths. */
export class SshBackendError extends ResourceError {
  /** Classified facts about a lost connection; the message ends with their description. */
  readonly connection?: SshConnectionLoss;

  constructor(
    code: string,
    source: string,
    effect: "not-applied" | "applied" | "unknown",
    /** Preserve only another sanitized backend failure, never raw transport diagnostics. */
    options?: { readonly cause?: SshBackendError; readonly connection?: SshConnectionLoss },
  ) {
    super(code, source, effect, options?.cause ? { cause: options.cause } : undefined);
    this.name = code === "CANCELLED" ? "AbortError" : "SshBackendError";
    if (options?.connection) {
      this.connection = options.connection;
      this.message = `${this.message}: ${describeSshConnectionLoss(options.connection)}`;
    }
  }
}

const snapshotSchema = Type.Object({
  bytes: Type.String(),
  version: Type.String({ pattern: "^[a-f0-9]{64}$" }),
});
const rangeDataSchema = Type.Object({
  bytes: Type.String({
    pattern: "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$",
    maxLength: 87_384,
  }),
  offset: Type.Integer({ minimum: 0 }),
  totalBytes: Type.Integer({ minimum: 0 }),
  revision: Type.String({ pattern: "^[a-f0-9]{64}$" }),
});
const rangeSchema = Type.Union([
  rangeDataSchema,
  Type.Object({
    tooLarge: Type.Literal(true),
    offset: Type.Integer({ minimum: 0 }),
    totalBytes: Type.Integer({ minimum: 0 }),
    revision: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  }),
]);
const journalSchema = Type.Object({
  directory: Type.String(),
  path: Type.String(),
  revision: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  sourceRevision: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
});
const entriesSchema = Type.Array(
  Type.Object({
    name: Type.String(),
    kind: Type.Union([
      Type.Literal("file"),
      Type.Literal("directory"),
      Type.Literal("symlink"),
      Type.Literal("other"),
    ]),
  }),
);
const statSchema = Type.Object({
  kind: Type.Union([Type.Literal("file"), Type.Literal("directory"), Type.Literal("other")]),
  size: Type.Integer({ minimum: 0 }),
  mode: Type.Integer({ minimum: 0 }),
  head: Type.Optional(Type.String()),
});
const lstatSchema = Type.Object({
  kind: Type.Union([
    Type.Literal("file"),
    Type.Literal("directory"),
    Type.Literal("symlink"),
    Type.Literal("other"),
  ]),
  size: Type.Integer({ minimum: 0 }),
  mode: Type.Integer({ minimum: 0 }),
  links: Type.Integer({ minimum: 0 }),
  identity: Type.Object({
    device: Type.String({ pattern: "^[0-9]+$" }),
    inode: Type.String({ pattern: "^[0-9]+$" }),
  }),
  revision: Type.String({ pattern: "^[a-f0-9]{64}$" }),
});
const objectSnapshotSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
  entries: Type.Array(
    Type.Object({
      relativePath: Type.String(),
      kind: lstatSchema.properties.kind,
      revision: lstatSchema.properties.revision,
      identity: lstatSchema.properties.identity,
      mode: Type.Integer({ minimum: 0 }),
      link: Type.Optional(Type.String()),
    }),
  ),
});
const deleteTimeoutSchema = Type.Object({
  removed: Type.Array(Type.String({ minLength: 1 })),
  next: Type.String({ minLength: 1 }),
});
const replySchema = Type.Union([
  Type.Object({ ok: Type.Literal(true), data: Type.Unknown() }),
  Type.Object({
    ok: Type.Literal(false),
    code: Type.String({ pattern: "^[A-Z][A-Z0-9_]*$" }),
    effect: Type.Union([
      Type.Literal("not-applied"),
      Type.Literal("applied"),
      Type.Literal("unknown"),
    ]),
  }),
]);
type Reply = Static<typeof replySchema>;

function parseReply(output: string, source: string, mutation: boolean): Reply {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new SshBackendError("INVALID_RESPONSE", source, mutation ? "unknown" : "not-applied");
  }
  if (!isReply(parsed))
    throw new SshBackendError("INVALID_RESPONSE", source, mutation ? "unknown" : "not-applied");
  return parsed;
}

/** Short SSH operations with explicit snapshots; long-lived service channels are separate. */
export class SshBackend {
  readonly target: SshTarget;
  #deleteWorker?: WindowsDeleteWorker;
  readonly #fileWorkers: SshFileWorkerPool;

  constructor(target: SshTarget, options: { readonly directFileWorker?: boolean } = {}) {
    validateSshTarget(target);
    // Windows workspaces become `/C:/...` once, so every later path uses one form.
    const workspace = remoteLocation(target.id, target.workspace, targetOs(target)).path;
    this.target = { ...target, workspace };
    this.#fileWorkers = new SshFileWorkerPool(this.target, options.directFileWorker);
  }

  /** Retain the target's file worker for a bounded operation; release it when the operation ends. */
  retainFileWorker(timeoutMs: number, signal?: AbortSignal): () => void {
    return this.#fileWorkers.retain(timeoutMs, signal);
  }

  /** Keep one Windows SSH process open across this delete's policy checks and mutation. */
  async withDeleteWorker<T>(
    path: string,
    context: BackendOperationContext,
    use: (backend: SshBackend) => Promise<T>,
  ): Promise<T> {
    if (targetOs(this.target) !== "windows") return use(this);
    const backend = new SshBackend(this.target);
    const worker = await WindowsDeleteWorker.start(
      this.target,
      remoteLocation(this.target.id, path).source,
      context,
    );
    backend.#deleteWorker = worker;
    try {
      return await use(backend);
    } finally {
      await worker.close();
    }
  }

  /** Inspect remote type and permissions without downloading content.
   * With `headBytes`, the same round trip also returns that many leading bytes of a regular file;
   * a file that cannot be read has no head.
   */
  async stat(
    filePath: string,
    context: BackendOperationContext = {},
    options: { readonly headBytes?: number } = {},
  ) {
    const data = await this.request(
      { operation: "stat", path: filePath, headBytes: options.headBytes },
      false,
      context,
    );
    this.checked(statSchema, data, filePath, false);
    const { head, ...info } = data;
    return head === undefined ? info : { ...info, head: Buffer.from(head, "base64") };
  }
  /** Inspect the entry itself without following links or reading content.
   * Identity is target-scoped; revision covers metadata, not a guarded content snapshot.
   */
  async lstat(filePath: string, context: BackendOperationContext = {}) {
    const data = await this.request({ operation: "lstat", path: filePath }, false, context);
    this.checked(lstatSchema, data, filePath, false);
    return data;
  }
  /** Read this account's native home, system temp and configured Pi directory.
   * Controller environment and configuration never become target cleanup permissions.
   */
  async temporaryEnvironment(context: BackendOperationContext = {}) {
    const data = await this.request(
      { operation: "temporary-environment", path: this.target.workspace },
      false,
      context,
    );
    this.checked(
      Type.Object({
        home: Type.String({ minLength: 1, pattern: "^/" }),
        temporary: Type.String({ minLength: 1, pattern: "^/" }),
        agentDirectory: Type.Optional(Type.String({ minLength: 1, pattern: "^/" })),
      }),
      data,
      this.target.workspace,
      false,
    );
    return data;
  }
  /** Snapshot a tree without following source links or downloading file contents. */
  async objectSnapshot(filePath: string, context: BackendOperationContext = {}) {
    const data = await this.request(
      { operation: "object-snapshot", path: filePath },
      false,
      context,
    );
    this.checked(objectSnapshotSchema, data, filePath, false);
    return data;
  }

  /** Create a missing directory, or verify an existing native directory, after host transfer policy.
   * Returns the directory's identity, read right after creation.
   */
  async ensureObjectDirectory(
    filePath: string,
    mode: number,
    revision: string | null,
    context: BackendOperationContext = {},
  ): Promise<{ readonly device: string; readonly inode: string }> {
    const data = await this.request(
      { operation: "mkdir-object", path: filePath, mode, revision },
      true,
      context,
    );
    this.checked(
      Type.Object({ device: Type.String(), inode: Type.String() }),
      data,
      filePath,
      true,
    );
    return data;
  }

  /** Create a missing link with its original native bytes; never follow or replace a destination link. */
  async createObjectLink(
    filePath: string,
    link: string,
    context: BackendOperationContext = {},
  ): Promise<void> {
    const data = await this.request(
      { operation: "symlink-object", path: filePath, link, revision: null },
      true,
      context,
    );
    this.checked(Type.Null(), data, filePath, true);
  }

  /** Publish a new directory's source mode after children are copied, with a fresh identity check. */
  async setObjectMode(
    filePath: string,
    mode: number,
    revision: string,
    context: BackendOperationContext = {},
  ): Promise<void> {
    const data = await this.request(
      { operation: "chmod-object", path: filePath, mode, revision },
      true,
      context,
    );
    this.checked(Type.Null(), data, filePath, true);
  }
  /** Try a same-device object rename after rechecking both approved trees.
   * False means a cross-device copy is needed; no endpoint object was changed.
   */
  async moveObject(
    source: FileObjectSnapshot,
    target: FileObjectSnapshot,
    context: BackendOperationContext = {},
  ): Promise<boolean> {
    const data = await this.request(
      {
        operation: "move-object",
        path: source.path,
        destination: target.path,
        sourceSnapshot: source,
        targetSnapshot: target,
      },
      true,
      context,
    );
    this.checked(Type.Boolean(), data, source.path, true);
    return data;
  }

  /** Capture a guarded, disk-backed regular-file journal on this target.
   * Copies and hashes bounded chunks; file bytes never enter the JSON transport.
   * The caller owns the returned directory and must release it after use.
   */
  async captureJournal(filePath: string, context: BackendOperationContext = {}) {
    const data = await this.request({ operation: "journal", path: filePath }, false, context);
    this.checked(journalSchema, data, filePath, false);
    return data;
  }
  /** Remove only the snapshot and empty directory created by captureJournal. */
  async releaseJournal(directory: string, context: BackendOperationContext = {}): Promise<void> {
    const data = await this.request(
      { operation: "journal-release", path: directory },
      false,
      context,
    );
    this.checked(Type.Null(), data, directory, false);
  }
  /** Read bytes and a version covering content, file identity and metadata in one snapshot. */
  async read(filePath: string, context: BackendOperationContext = {}) {
    const data = await this.request({ operation: "read", path: filePath }, false, context);
    this.checked(snapshotSchema, data, filePath, false);
    return { bytes: Buffer.from(data.bytes, "base64"), version: data.version };
  }

  /** Read an original byte window; the file must keep its revision meanwhile.
   * A negative offset counts from the end, both clamp to the file, and an omitted limit reads to
   * the end. The revision fingerprints inode and metadata, not a guarded write snapshot.
   * Small bounded windows use the file worker with a total deadline; larger windows stream with
   * a deadline for startup and each wait for the target's bytes (default 30 s in both cases).
   */
  async readRange(
    filePath: string,
    offset: number,
    limit: number | undefined,
    context: BackendOperationContext = {},
  ) {
    if (
      !Number.isSafeInteger(offset) ||
      (limit !== undefined && !(Number.isSafeInteger(limit) && limit >= 0))
    )
      throw new TypeError("Byte offset and limit must be safe integers; limit must be nonnegative");
    const deadline = performance.now() + (context.timeoutMs ?? 30_000);
    let fallbackRevision: string | undefined;
    let streamContext = context;
    if (!this.#deleteWorker && limit !== undefined) {
      const data = await this.request(
        { operation: "read-range", path: filePath, offset, limit },
        false,
        context,
      );
      if (
        typeof data === "object" &&
        data !== null &&
        "bytes" in data &&
        typeof data.bytes === "string" &&
        data.bytes.length > 87_384
      )
        throw new SshBackendError(
          "INVALID_RESPONSE",
          remoteLocation(this.target.id, filePath).source,
          "not-applied",
        );
      this.checked(rangeSchema, data, filePath, false);
      const expectedOffset = Math.min(
        data.totalBytes,
        Math.max(0, offset < 0 ? data.totalBytes + offset : offset),
      );
      if (data.offset !== expectedOffset)
        throw new SshBackendError(
          "INVALID_RESPONSE",
          remoteLocation(this.target.id, filePath).source,
          "not-applied",
        );
      if (!("tooLarge" in data)) {
        if (Math.min(limit, data.totalBytes - data.offset) > 65_536)
          throw new SshBackendError(
            "INVALID_RESPONSE",
            remoteLocation(this.target.id, filePath).source,
            "not-applied",
          );
        const bytes = Buffer.from(data.bytes, "base64");
        if (bytes.length !== Math.min(limit, data.totalBytes - data.offset))
          throw new SshBackendError(
            "INVALID_RESPONSE",
            remoteLocation(this.target.id, filePath).source,
            "not-applied",
          );
        return { bytes, offset: data.offset, totalBytes: data.totalBytes, revision: data.revision };
      }
      if (Math.min(limit, data.totalBytes - data.offset) <= 65_536)
        throw new SshBackendError(
          "INVALID_RESPONSE",
          remoteLocation(this.target.id, filePath).source,
          "not-applied",
        );
      fallbackRevision = data.revision;
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        throw new SshBackendError(
          "TIMEOUT",
          remoteLocation(this.target.id, filePath).source,
          "not-applied",
        );
      streamContext = { ...context, timeoutMs: remaining };
    }
    const chunks: Buffer[] = [];
    const window = await readSshFileStream(
      this.target,
      filePath,
      { offset, limit, revision: fallbackRevision, idleMs: context.timeoutMs ?? 30_000 },
      async (bytes) => {
        chunks.push(bytes);
      },
      streamContext,
    );
    return {
      bytes: Buffer.concat(chunks, window.length),
      offset: window.offset,
      totalBytes: window.size,
      revision: window.revision,
    };
  }

  /** Stream a whole regular file through one channel while it keeps an lstat `revision`.
   * `consume` gets ordered chunks and paces the stream. Only startup has a deadline; callers
   * that need to detect a stalled transfer abort through `context.signal`.
   */
  async readStream(
    filePath: string,
    revision: string,
    consume: (bytes: Buffer) => Promise<void>,
    context: BackendOperationContext = {},
  ): Promise<{ readonly totalBytes: number; readonly sha256: string }> {
    const sent = await readSshFileStream(this.target, filePath, { revision }, consume, context);
    return { totalBytes: sent.length, sha256: sent.sha256 };
  }

  /** List directory entries without following symlinks or losing their names. */
  async list(directory: string, context: BackendOperationContext = {}) {
    const data = await this.request({ operation: "list", path: directory }, false, context);
    this.checked(entriesSchema, data, directory, false);
    return data;
  }

  /** Replace bytes after checking a snapshot version, or require absence with expected=null. */
  async write(
    filePath: string,
    bytes: Uint8Array,
    expected: string | null,
    context: BackendOperationContext = {},
  ): Promise<string> {
    const data = await this.request(
      {
        operation: "write",
        path: filePath,
        bytes: Buffer.from(bytes).toString("base64"),
        expected,
      },
      true,
      context,
    );
    this.checked(Type.String({ pattern: "^[a-f0-9]{64}$" }), data, filePath, true);
    return data;
  }

  /** Copy a regular file within this target without sending its bytes over SSH.
   * Require metadata revisions from lstat; null requires an absent destination.
   * Missing destination parents are created after preflight. IDE locks and a final revision
   * check do not provide CAS against external writers.
   */
  async copy(
    filePath: string,
    destination: string,
    sourceRevision: string,
    targetRevision: string | null,
    context: BackendOperationContext = {},
  ): Promise<void> {
    return this.copyEntry("copy", filePath, destination, sourceRevision, targetRevision, context);
  }

  /** Restore journal bytes while keeping an existing hard-linked destination inode.
   * Linked restoration is in-place, not atomic, and interruption can have an unknown effect.
   */
  async restoreJournal(
    filePath: string,
    destination: string,
    sourceRevision: string,
    targetRevision: string | null,
    context: BackendOperationContext = {},
  ): Promise<void> {
    return this.copyEntry(
      "restore",
      filePath,
      destination,
      sourceRevision,
      targetRevision,
      context,
    );
  }

  private async copyEntry(
    operation: "copy" | "restore",
    filePath: string,
    destination: string,
    sourceRevision: string,
    targetRevision: string | null,
    context: BackendOperationContext,
  ): Promise<void> {
    const data = await this.request(
      {
        operation,
        path: filePath,
        destination,
        sourceRevision,
        targetRevision,
      },
      true,
      context,
    );
    this.checked(Type.Null(), data, filePath, true);
  }
  /** Move a regular entry after metadata checks. Same-filesystem moves keep its inode.
   * Cross-filesystem moves copy then unlink; interruption can leave an unknown partial effect.
   * Missing destination parents are created after preflight. The final check is not external-writer CAS.
   */
  async move(
    filePath: string,
    destination: string,
    sourceRevision: string,
    targetRevision: string | null,
    context: BackendOperationContext = {},
  ): Promise<void> {
    const data = await this.request(
      {
        operation: "move",
        path: filePath,
        destination,
        sourceRevision,
        targetRevision,
      },
      true,
      context,
    );
    this.checked(Type.Null(), data, filePath, true);
  }

  /** Resolve a target-native path, requiring each followed entry to exist. */
  async realpath(filePath: string, context: BackendOperationContext = {}): Promise<string> {
    const data = await this.request({ operation: "realpath", path: filePath }, false, context);
    this.checked(Type.String({ minLength: 1 }), data, filePath, false);
    if (!data.startsWith("/"))
      throw new SshBackendError("INVALID_RESPONSE", filePath, "not-applied");
    return data;
  }

  /** Query target Git with inherited Git overrides removed and optional locks disabled. */
  async queryGit(
    cwd: string,
    args: string[],
    context: BackendOperationContext = {},
  ): Promise<string> {
    const data = await this.request({ operation: "git-query", path: cwd, args }, false, {
      ...context,
      timeoutMs: 5000,
    });
    this.checked(Type.String(), data, cwd, false);
    return data;
  }

  /** Remove one policy-approved object after its final identity check.
   * Recursive deletion never follows symlink entries. It has no rollback; failures
   * after removal starts have unknown effects. Call only after host deletion policy.
   */
  async removeObject(
    filePath: string,
    revision: string,
    context: BackendOperationContext = {},
  ): Promise<void> {
    const data = await this.request(
      { operation: "delete-object", path: filePath, revision },
      true,
      context,
    );
    if (this.#deleteWorker && Value.Check(deleteTimeoutSchema, data)) {
      const source = remoteLocation(this.target.id, filePath).source;
      const error = new SshBackendError(
        "DELETE_TIMEOUT",
        source,
        data.removed.length === 0 ? "not-applied" : "unknown",
      );
      error.message +=
        data.removed.length === 0
          ? "; nothing was removed."
          : `; removed relative paths: ${data.removed.map((name) => JSON.stringify(name)).join(", ")}. The root remains; this delete left all other entries untouched, starting at ${JSON.stringify(data.next)}.`;
      throw error;
    }
    this.checked(Type.Null(), data, filePath, true);
  }
  /** Remove the regular entry after an lstat metadata check, without downloading content. */
  async removeEntry(
    filePath: string,
    revision: string,
    context: BackendOperationContext = {},
  ): Promise<void> {
    const data = await this.request(
      { operation: "unlink", path: filePath, revision },
      true,
      context,
    );
    this.checked(Type.Null(), data, filePath, true);
  }
  /** Remove one regular file only when its current content still matches the snapshot. */
  async remove(
    filePath: string,
    expected: string,
    context: BackendOperationContext = {},
  ): Promise<void> {
    const data = await this.request(
      { operation: "remove", path: filePath, expected },
      true,
      context,
    );
    this.checked(Type.Null(), data, filePath, true);
  }

  /** Publish a private index under Git’s index lock after entry and HEAD checks.
   * Uncooperative external writers can still race the final check; lost replies remain unknown.
   */
  async writeGitIndex(
    cwd: string,
    update: SshGitIndexWrite,
    context: BackendOperationContext = {},
  ): Promise<void> {
    const bytes = Buffer.from(update.text, "utf8");
    if (bytes.length > 32 * 1024 * 1024)
      throw new SshBackendError(
        "CONTENT_LIMIT",
        remoteLocation(this.target.id, cwd).source,
        "not-applied",
      );
    const { text: _text, expectedIndexText, expectedWorktreeText, ...state } = update;
    const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const data = await this.request(
      {
        operation: "gitIndex",
        path: cwd,
        ...state,
        bytes: bytes.toString("base64"),
        expectedIndexHash: digest(expectedIndexText),
        ...(expectedWorktreeText !== undefined && {
          expectedWorktreeHash: digest(expectedWorktreeText),
        }),
      },
      true,
      context,
    );
    this.checked(Type.Null(), data, cwd, true);
  }
  /** Execute exact argv in remote cwd and await owned native cleanup before returning.
   * Nonzero program exits are results; interrupted commands may already have changed files.
   */
  async execute(
    command: SshCommand,
    args: readonly string[],
    cwd: string,
    context: BackendOperationContext & Pick<SshProcessContext, "env"> = {},
  ) {
    return runOwnedSshCommand(
      { ...this.target, workspace: cwd },
      command,
      args,
      remoteLocation(this.target.id, cwd).source,
      {
        signal: context.signal,
        timeoutMs: context.timeoutMs ?? 30_000,
        env: context.env,
        maxBytes: 32 * 1024 * 1024,
        limitCode: "CONTENT_LIMIT",
        closeInput: true,
        effect: "unknown",
      },
    );
  }

  /** Run a read-only program on the target, without a shell. `args` gets the file's path in the
   * form that programs there accept. Resolves undefined when the target has no such program.
   */
  async runOnFile(
    program: string,
    filePath: string,
    args: (nativePath: string) => readonly string[],
    context: BackendOperationContext & { readonly maxBytes: number },
  ) {
    try {
      return await runOwnedSshCommand(
        { ...this.target, workspace: neutralDirectory(this.target) },
        program,
        args(sshNativePath(filePath, targetOs(this.target))),
        remoteLocation(this.target.id, filePath).source,
        {
          signal: context.signal,
          timeoutMs: context.timeoutMs ?? 30_000,
          maxBytes: context.maxBytes,
          closeInput: true,
          effect: "not-applied",
        },
      );
    } catch (error) {
      // The neutral directory always exists, so only the program can be missing.
      if (error instanceof SshBackendError && error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** Perform a read-only formatter discovery probe in the target's pooled file worker. */
  async formatterProbe(
    operation: "formatter-config-paths" | "formatter-executables" | "formatter-evidence",
    project: string,
    input: Readonly<Record<string, unknown>> = {},
    context: BackendOperationContext = {},
  ): Promise<unknown> {
    return this.request({ ...input, operation, path: project }, false, context);
  }

  /** Open remote service stdio with ordered input, bounded buffers and owned-process cleanup. */
  async startProcess(
    command: SshCommand,
    args: readonly string[],
    cwd: string,
    context: SshProcessContext = {},
  ): Promise<SshProcessChannel> {
    return startSshProcess(this.target, command, args, cwd, context);
  }

  private checked<T extends TSchema>(
    schema: T,
    value: unknown,
    filePath: string,
    mutation: boolean,
  ): asserts value is Static<T> {
    if (!Value.Check(schema, value))
      throw new SshBackendError(
        "INVALID_RESPONSE",
        remoteLocation(this.target.id, filePath).source,
        mutation ? "unknown" : "not-applied",
      );
  }

  private async request(
    input: Readonly<Record<string, unknown>>,
    mutation: boolean,
    context: BackendOperationContext,
  ): Promise<unknown> {
    const filePath =
      typeof input.path === "string"
        ? input.path
        : typeof input.cwd === "string"
          ? input.cwd
          : this.target.workspace;
    const source = remoteLocation(this.target.id, filePath).source;
    const deadline = context.timeoutMs ?? 30_000;
    if (!Number.isFinite(deadline) || deadline <= 0)
      throw new TypeError("SSH operation deadline must be positive");
    context.signal?.throwIfAborted();
    const output = this.#deleteWorker
      ? await this.#deleteWorker.request(input, source, mutation, deadline)
      : input.operation === "gitIndex"
        ? await this.requestOnce(input, source, filePath, mutation, context, deadline)
        : await this.#fileWorkers.request(input, source, mutation, context, deadline, (reply) => {
            parseReply(reply, source, mutation);
          });
    const parsed = parseReply(output, source, mutation);
    if (!parsed.ok) throw new SshBackendError(parsed.code, source, parsed.effect);
    return parsed.data;
  }
  private async requestOnce(
    input: Readonly<Record<string, unknown>>,
    source: string,
    filePath: string,
    mutation: boolean,
    context: BackendOperationContext,
    deadline: number,
  ): Promise<string> {
    const program = await sshWorkerBundle(targetOs(this.target), "file");
    // Filesystem operands are absolute. A neutral existing cwd must not turn the workspace
    // into a sandbox or prevent creation beneath a missing parent.
    const neutral = neutralDirectory(this.target);
    const result = await runOwnedSshCommand(
      { ...this.target, workspace: input.operation === "gitIndex" ? filePath : neutral },
      remotePython(program),
      [],
      source,
      {
        signal: context.signal,
        timeoutMs: deadline,
        maxBytes: 48 * 1024 * 1024,
        limitCode: "CONTENT_LIMIT",
        effect: mutation ? "unknown" : "not-applied",
        input: Buffer.from(JSON.stringify(input)),
      },
    );
    if (result.exitCode !== 0)
      throw new SshBackendError(
        "REMOTE_OPERATION_FAILED",
        source,
        mutation ? "unknown" : "not-applied",
      );
    return result.stdout.toString("utf8");
  }
}

function isReply(value: unknown): value is Reply {
  return Value.Check(replySchema, value);
}
