import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  connectReadPlugin,
  READ_API_VERSION,
  READ_PROTOCOL,
  type ReadCompletionEvent,
  type ReadRequest,
} from "./read.ts";
import {
  connectTextEditorPlugin,
  TEXT_EDITOR_API_VERSION,
  TEXT_EDITOR_PROTOCOL,
  type AppliedTextChange,
  type TextDocument,
} from "./text-editor.ts";

import type {
  AfterDeleteEvent,
  BeforeDeleteEvent,
  TextMutationGuardContext,
  TextMutationPathPlan,
} from "pi-agent-text-editor/api/mutation-guard";
export type { AfterDeleteEvent, BeforeDeleteEvent } from "pi-agent-text-editor/api/mutation-guard";

/** A policy over a whole file, directory, or symlink before removal. */
export interface BeforeDeleteHook {
  readonly id: string;
  run(event: BeforeDeleteEvent): FileHookDecision | Promise<FileHookDecision>;
}

/** Register a fail-closed deletion policy; allowing never bypasses built-in safety or approval. */
export function connectBeforeDeleteHook(
  pi: ExtensionAPI,
  hook: BeforeDeleteHook,
): void | Promise<void> {
  assertHook(hook);
  return connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: `hook/before-delete/${hook.id}`,
    setup(api) {
      api.addDeleteGuard({ id: hook.id, guard: (event) => hook.run(event) });
    },
  });
}
/** An observer of a successful whole-object Delete. */
export interface AfterDeleteHook {
  readonly id: string;
  run(event: AfterDeleteEvent): void | Promise<void>;
}

/** Observe a successful Delete. Observer failures do not change its result. */
export function connectAfterDeleteHook(
  pi: ExtensionAPI,
  hook: AfterDeleteHook,
): void | Promise<void> {
  assertHook(hook);
  return connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: `hook/after-delete/${hook.id}`,
    setup(api) {
      api.onDidDelete((event) => hook.run(event));
    },
  });
}

/** The decision returned by a file policy hook. */
export type FileHookDecision =
  | { readonly decision: "allow" }
  | { readonly decision: "deny"; readonly reason: string };

/** A resolved Resource that is about to be read. */
export interface BeforeReadEvent {
  readonly requestedSource: string;
  readonly resourceSource: string;
  readonly resolvedBy: string;
  readonly cwd: string;
  readonly request: ReadRequest;
  readonly audience: "agent" | "script";
  readonly signal?: AbortSignal;
}

export interface BeforeReadHook {
  readonly id: string;
  run(event: BeforeReadEvent): FileHookDecision | Promise<FileHookDecision>;
}

/** A complete, resolved mutation plan before its first write. */
export interface BeforeEditEvent {
  readonly cwd: string;
  /** Executing call ID. A coalesced Codemode transaction uses the enclosing call ID. */
  readonly toolCallId?: string;
  readonly intent: "edit" | "restore" | "mixed";
  readonly resources: readonly {
    readonly resourceSource: string;
    readonly existed: boolean;
    /** True for removal, not for a file saved with zero bytes. */
    readonly deleted: boolean;
    readonly before: TextDocument;
    readonly after: TextDocument;
    readonly changes: readonly AppliedTextChange[];
    /** Exact binary bytes for whole-file operations; before/after text is empty in this case. */
    readonly binary?: { readonly before: Uint8Array; readonly after: Uint8Array };
  }[];
  readonly signal?: AbortSignal;
}

export interface BeforeEditHook {
  /** Omit to receive the complete content-aware plan. */
  readonly pathsOnly?: false;
  readonly id: string;
  run(event: BeforeEditEvent): FileHookDecision | Promise<FileHookDecision>;
}

/** A mutation plan for policies that only need identities and existence, not file contents. */
export interface BeforeEditPathEvent extends Omit<BeforeEditEvent, "resources"> {
  readonly resources: readonly {
    readonly resourceSource: string;
    readonly existed: boolean;
    readonly deleted: boolean;
  }[];
}

export interface BeforeEditPathHook {
  /** Opt into path-only plans so directory transfers need not retain file contents. */
  readonly pathsOnly: true;
  readonly id: string;
  run(event: BeforeEditPathEvent): FileHookDecision | Promise<FileHookDecision>;
}

/** A final saved Resource after post-processing and rereading. */
export interface AfterEditEvent {
  /** Same ID as the before-edit plan that published this version. */
  readonly toolCallId?: string;
  readonly source: string;
  readonly resourceSource: string;
  readonly resolvedBy: string;
  readonly cwd: string;
  readonly existed: boolean;
  readonly before: TextDocument;
  readonly after: TextDocument;
  readonly intent: "edit" | "restore" | "mixed";
  readonly signal?: AbortSignal;
}

export type AfterEditResult = void | {
  readonly feedback: string;
  readonly tone?: "info" | "warning" | "error";
};

export interface AfterEditHook {
  readonly id: string;
  run(event: AfterEditEvent): AfterEditResult | Promise<AfterEditResult>;
}

/** Register a fail-closed policy over resolved Resources before content is read. */
export function connectBeforeReadHook(
  pi: ExtensionAPI,
  hook: BeforeReadHook,
): void | Promise<void> {
  assertHook(hook);
  return connectReadPlugin(pi, {
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
    id: `hook/before-read/${hook.id}`,
    setup(api) {
      api.addResourceGuard({
        id: hook.id,
        async guard(event) {
          const result = await hook.run(event);
          return result.decision === "allow"
            ? { kind: "accepted" }
            : { kind: "rejected", reason: result.reason };
        },
      });
    },
  });
}

/** One Resource that a successful Read tool call returned. */
export type AfterReadEvent = ReadCompletionEvent;

/** An observer of successful Read tool calls. */
export interface AfterReadHook {
  readonly id: string;
  run(event: AfterReadEvent): void | Promise<void>;
}

/** Observe each Resource a successful Read tool call returns. Observer failures do not change its result. */
export function connectAfterReadHook(pi: ExtensionAPI, hook: AfterReadHook): void | Promise<void> {
  assertHook(hook);
  return connectReadPlugin(pi, {
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
    id: `hook/after-read/${hook.id}`,
    setup(api) {
      api.onDidRead((event) => hook.run(event));
    },
  });
}

/** Register a fail-closed policy over complete mutation plans before writing. */
export function connectBeforeEditHook(
  pi: ExtensionAPI,
  hook: BeforeEditHook | BeforeEditPathHook,
): void | Promise<void> {
  if (hook.pathsOnly) return connectBeforeEditPathHook(pi, hook);
  assertHook(hook);
  return connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: `hook/before-edit/${hook.id}`,
    preserveToolCallBoundaries: true,
    setup(api) {
      api.addMutationGuard({
        id: hook.id,
        async guard(plan, context) {
          const decision = await hook.run({
            cwd: context.cwd,
            ...(context.toolCallId === undefined ? {} : { toolCallId: context.toolCallId }),
            intent: context.intent ?? "edit",
            resources: plan.resources.map((resource) => ({
              resourceSource: resource.source,
              existed: resource.existed,
              deleted: resource.deleted,
              before: resource.before,
              after: resource.after,
              changes: resource.changes,
              ...(resource.binary === undefined ? {} : { binary: resource.binary }),
            })),
            ...(context.signal !== undefined && { signal: context.signal }),
          });
          return decision.decision === "allow"
            ? { kind: "accepted" }
            : {
                kind: "rejected",
                rejection: {
                  code: "MUTATION_REJECTED",
                  reason: decision.reason,
                  message: `Edit blocked by hook ${hook.id}: ${decision.reason}`,
                  effect: "not-applied",
                },
              };
        },
      });
    },
  });
}

/** Register a fail-closed policy that needs Resource identities but not their contents. */
function connectBeforeEditPathHook(
  pi: ExtensionAPI,
  hook: BeforeEditPathHook,
): void | Promise<void> {
  assertHook(hook);
  return connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: `hook/before-edit/${hook.id}`,
    preserveToolCallBoundaries: true,
    setup(api) {
      async function guard(plan: TextMutationPathPlan, context: TextMutationGuardContext) {
        const decision = await hook.run({
          cwd: context.cwd,
          ...(context.toolCallId === undefined ? {} : { toolCallId: context.toolCallId }),
          intent: context.intent ?? "edit",
          resources: plan.resources.map((resource) => ({
            resourceSource: resource.source,
            existed: resource.existed,
            deleted: resource.deleted,
          })),
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        });
        return decision.decision === "allow"
          ? { kind: "accepted" as const }
          : {
              kind: "rejected" as const,
              rejection: {
                code: "MUTATION_REJECTED",
                reason: decision.reason,
                message: `Edit blocked by hook ${hook.id}: ${decision.reason}`,
                effect: "not-applied" as const,
              },
            };
      }
      api.addMutationGuard({ id: hook.id, guard, directoryGuard: guard });
    },
  });
}

/** Register an advisory check over final saved edits. Feedback never rolls back the write. */
export function connectAfterEditHook(pi: ExtensionAPI, hook: AfterEditHook): void | Promise<void> {
  assertHook(hook);
  return connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: `hook/after-edit/${hook.id}`,
    preserveToolCallBoundaries: true,
    setup(api) {
      api.onDidEdit(async (completion) => {
        if (completion.postProcessing === "deferred") return;
        try {
          return await hook.run(completion);
        } catch (error) {
          return {
            feedback: `After-edit hook ${hook.id} failed after the edit was saved: ${error instanceof Error ? error.message : String(error)}`,
            tone: "error" as const,
          };
        }
      });
    },
  });
}

function assertHook(hook: { readonly id: string; readonly run: unknown }): void {
  if (hook.id.trim().length === 0 || typeof hook.run !== "function") {
    throw new TypeError("A file hook needs a non-empty id and run function");
  }
}
