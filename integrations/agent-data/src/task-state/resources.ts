import { type Resource, ResourceError, type ResourceResolver } from "pi-agent-ide/api/resource";
import type { SearchResolver } from "pi-agent-ide/api/search";
import type { Task } from "#agent-data/providers.ts";
import { isTaskSource, listSource, parseTaskAddress, type TaskAddress } from "./address.ts";
import { formatTaskList, syncSummary } from "./format.ts";
import { resourceFailure, type TaskState, type TaskStateCall } from "./service.ts";

type ResourceRead = NonNullable<Extract<Resource, { read: unknown }>["read"]>;
type Blocks = Parameters<NonNullable<Extract<Resource, { write: unknown }>["write"]>>[0];

function parsed(source: string): TaskAddress {
  const address = parseTaskAddress(source);
  if (!address) throw new ResourceError("TASK_MEMORY_INVALID_ADDRESS", source, "not-applied");
  return address;
}

function textOf(blocks: Blocks, source: string): string {
  const block = blocks.at(0);
  if (blocks.length !== 1 || block?.type !== "text")
    throw new ResourceError("TASK_MEMORY_TEXT_REQUIRED", source, "not-applied");
  return block.text;
}

const WRITE_TARGET_HINT: Partial<Record<TaskAddress["kind"], string>> = {
  "milestone-new": "Write the milestone text here to add it to the issue's milestone log.",
  sync: "Write to this resource to mirror the issue's pending task memory to Linear now.",
  "task-new":
    'Write a JSON object here to create a task: {"title": "...", "description": "...", "status": "...", "labels": ["..."], "assignee": "..."}. Only the title is required.',
  "comment-new": "Write the comment text here to add it to the task.",
};

/** Text of a read-only or action address, fetched when read. */
async function readOnlyText(
  state: TaskState,
  call: TaskStateCall,
  address: TaskAddress,
): Promise<string> {
  if (address.kind === "overview") return state.overview(call, address.identifier);
  if (address.kind === "history") return state.history(call, address);
  if (address.kind === "version") return state.version(call, address);
  if (address.kind === "milestones") return state.milestones(call, address.identifier);
  if (address.kind === "section")
    return (await state.readSection(call, address, { observe: true })).body;
  if (address.kind === "list") return state.cards.list(call, address);
  if (address.kind === "comments")
    return state.cards.comments(call, address.identifier, address.source);
  if (address.kind === "field")
    return (await state.cards.readField(call, address, { observe: true })).text;
  return WRITE_TARGET_HINT[address.kind] ?? "";
}

/** The `read` of a resource whose text is fetched on every read. */
function readOnlyRead(state: TaskState, address: TaskAddress, cwd: string): ResourceRead {
  return async (operation) => {
    try {
      const text = await readOnlyText(state, { cwd, signal: operation.signal }, address);
      return [{ type: "text", text }];
    } catch (error) {
      throw resourceFailure(error, address.source);
    }
  };
}

/** Read resolver: a section read records the version this session has seen. */
export function createReadResolver(state: TaskState): ResourceResolver {
  return {
    id: "task-memory",
    tryResolve(source, context) {
      if (!isTaskSource(source)) return Promise.resolve({ kind: "not-handled" });
      let address: TaskAddress;
      try {
        address = parsed(source);
      } catch (error) {
        return Promise.resolve({ kind: "failed", error });
      }
      return Promise.resolve({
        kind: "resolved",
        resource: {
          source: address.source,
          read: readOnlyRead(state, address, context.cwd),
        },
      });
    },
  };
}

/**
 * Editor resolver: a section is fetched when the edit starts, and the edited text is saved only if
 * the section still has that version. Other addresses are readable sources for copies.
 */
export function createEditorResolver(state: TaskState): ResourceResolver {
  return {
    id: "task-memory",
    async tryResolve(source, context) {
      if (!isTaskSource(source)) return { kind: "not-handled" };
      try {
        const address = parsed(source);
        if (address.kind === "field") {
          let snapshot = await state.cards.readField(
            { cwd: context.cwd, signal: context.signal },
            address,
            { observe: false },
          );
          return {
            kind: "resolved",
            resource: {
              source: address.source,
              get sourceBytes() {
                return Buffer.from(snapshot.text, "utf8");
              },
              read: () => Promise.resolve([{ type: "text", text: snapshot.text }]),
              async write(blocks, operation) {
                const text = textOf(blocks, address.source);
                try {
                  const saved = await state.cards.saveEdit(
                    { cwd: context.cwd, signal: operation.signal },
                    address,
                    text,
                    snapshot.version,
                  );
                  snapshot = { text, version: saved.version };
                } catch (error) {
                  throw resourceFailure(error, address.source);
                }
              },
            },
          };
        }
        if (address.kind !== "section") {
          return {
            kind: "resolved",
            resource: {
              source: address.source,
              read: readOnlyRead(state, address, context.cwd),
              write() {
                return Promise.reject(
                  new ResourceError("TASK_MEMORY_READ_ONLY", address.source, "not-applied"),
                );
              },
            },
          };
        }
        let snapshot = await state.readSection(
          { cwd: context.cwd, signal: context.signal },
          address,
          { observe: false },
        );
        return {
          kind: "resolved",
          resource: {
            source: address.source,
            get sourceBytes() {
              return Buffer.from(snapshot.body, "utf8");
            },
            read: () => Promise.resolve([{ type: "text", text: snapshot.body }]),
            async write(blocks, operation) {
              const body = textOf(blocks, address.source);
              try {
                const saved = await state.saveEdit(
                  { cwd: context.cwd, signal: operation.signal },
                  address,
                  body,
                  snapshot.version,
                );
                snapshot = { body, version: saved.version };
              } catch (error) {
                throw resourceFailure(error, address.source);
              }
            },
          },
        };
      } catch (error) {
        return { kind: "failed", error: resourceFailure(error, source) };
      }
    },
  };
}

interface TaskSearchPayload {
  readonly source: string;
  readonly tasks: readonly Task[];
  readonly next?: string;
}

const SEARCH_LIMIT = 20;

/**
 * Search resolver: the query's words against the tasks of the project's task provider. The path
 * `task://` searches all tasks; `task://?status=...` narrows the search.
 */
export function createSearchResolver(state: TaskState): SearchResolver {
  return {
    id: "task-memory",
    readResources: (request) => (isTaskSource(request.path) ? [request.path] : []),
    async tryResolve(request, context) {
      if (!isTaskSource(request.path)) return { kind: "not-handled" };
      const address = parseTaskAddress(request.path);
      if (address?.kind !== "list")
        return {
          kind: "failed",
          error: new ResourceError("TASK_MEMORY_INVALID_ADDRESS", request.path, "not-applied"),
        };
      try {
        const filter = {
          ...address.filter,
          query: request.query,
          limit: request.limit ?? address.filter.limit ?? SEARCH_LIMIT,
        };
        const page = await state.cards.page(
          { cwd: context.cwd, signal: context.signal },
          address.source,
          filter,
        );
        const payload: TaskSearchPayload = {
          source: address.source,
          tasks: page.tasks,
          ...(page.nextCursor ? { next: listSource({ ...filter, cursor: page.nextCursor }) } : {}),
        };
        return { kind: "resolved", payload };
      } catch (error) {
        return { kind: "failed", error: resourceFailure(error, address.source) };
      }
    },
    toScriptData: (payload) => ({
      kind: "custom",
      resolverId: "task-memory",
      value: { tasks: (payload as TaskSearchPayload).tasks },
    }),
    format(raw) {
      const payload = raw as TaskSearchPayload;
      const text = formatTaskList(
        payload.tasks,
        payload.next ? { source: payload.next } : undefined,
        "No tasks match.",
      );
      return { content: [{ type: "text", text }], details: { source: payload.source, payload } };
    },
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface SemanticResult {
  readonly source: string;
  readonly summary: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly script: Readonly<Record<string, unknown>>;
}

/** Whole-resource Write: replace a section, add a milestone or request a sync. */
export async function executeWrite(
  state: TaskState,
  call: TaskStateCall,
  input: Record<string, unknown>,
): Promise<SemanticResult> {
  const address = parsed(String(input.path));
  if (typeof input.content !== "string" || input.image !== undefined)
    throw new ResourceError("TASK_MEMORY_TEXT_REQUIRED", address.source, "not-applied");
  try {
    switch (address.kind) {
      case "section": {
        const saved = await state.writeWhole(call, address, input.content);
        const summary =
          saved.status === "unchanged"
            ? `${address.source} already has this text (v${saved.version}).`
            : `Saved ${address.source} as v${saved.version}.`;
        return {
          source: address.source,
          summary,
          data: {
            kind: "task-memory-section",
            effect: "applied",
            unchanged: saved.status === "unchanged",
            version: saved.version,
          },
          script: { source: address.source, version: saved.version },
        };
      }
      case "milestone-new": {
        const added = await state.addMilestone(
          call,
          address.identifier,
          address.source,
          input.content,
        );
        const log = `task://${address.identifier}/milestones`;
        return {
          source: log,
          summary: `Added milestone #${added.id} to ${log}.`,
          data: { kind: "task-memory-milestone", effect: "applied", milestoneId: added.id },
          script: { source: log, milestoneId: added.id },
        };
      }
      case "field": {
        const saved = await state.cards.writeWhole(call, address, input.content);
        const summary = saved.unchanged
          ? `${address.source} already has this text.`
          : `Updated ${address.source}.${saved.incomplete ? `\n${saved.incomplete}` : ""}`;
        return {
          source: address.source,
          summary,
          data: {
            kind: "task-field",
            effect: "applied",
            unchanged: saved.unchanged,
            version: saved.version,
          },
          script: { source: address.source, version: saved.version },
        };
      }
      case "task-new": {
        const { task, incomplete } = await state.cards.create(call, address.source, input.content);
        const source = `task://${task.id}`;
        return {
          source,
          summary: `Created ${source}: ${task.title}${task.url ? `\nLink: ${task.url}` : ""}${incomplete ? `\n${incomplete}` : ""}`,
          data: { kind: "task-created", effect: "applied", id: task.id, status: task.status },
          script: { source, id: task.id, status: task.status, url: task.url },
        };
      }
      case "comment-new": {
        const comment = await state.cards.addComment(
          call,
          address.identifier,
          address.source,
          input.content,
        );
        const log = `task://${address.identifier}/comments`;
        return {
          source: log,
          summary: `Added a comment to ${log}.`,
          data: { kind: "task-comment", effect: "applied", commentId: comment.id },
          script: { source: log, commentId: comment.id },
        };
      }
      case "sync": {
        const report = await state.sync(call, address.identifier);
        if (!report)
          return {
            source: address.source,
            summary: `${address.identifier} task memory is stored locally; there is nothing to mirror.`,
            data: { kind: "task-memory-sync", effect: "applied", ok: true, mirrored: false },
            script: { source: address.source, ok: true, mirrored: false },
          };
        const ok = report.errors.length === 0;
        return {
          source: address.source,
          summary: syncSummary(address.identifier, report),
          data: { kind: "task-memory-sync", effect: "applied", ok, mirrored: true, report },
          script: { source: address.source, ok, mirrored: true, ...report },
        };
      }
      default: {
        throw new ResourceError("TASK_MEMORY_READ_ONLY", address.source, "not-applied");
      }
    }
  } catch (error) {
    throw resourceFailure(error, address.source);
  }
}

/** Selects Write calls addressed to task memory. */
export function isTaskWrite(value: unknown): boolean {
  return isTaskSource(record(value)?.path);
}

/** Selects whole-object Delete or Move calls, which task memory does not support. */
export function isWholeTaskObjectCall(value: unknown): boolean {
  const input = record(value);
  if (!input) return false;
  const selectors = [
    "at",
    "from",
    "after",
    "through",
    "before",
    "targetAt",
    "targetFrom",
    "targetAfter",
    "targetThrough",
    "targetBefore",
  ];
  return (
    selectors.every((key) => input[key] === undefined) &&
    (isTaskSource(input.path) || isTaskSource(input.target))
  );
}

export function inputRecord(value: unknown): Record<string, unknown> {
  return record(value) ?? {};
}
