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
    readonly before: TextDocument;
    readonly after: TextDocument;
    readonly changes: readonly AppliedTextChange[];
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
  }[];
}

export interface BeforeEditPathHook {
  /** The hook gets the paths without the texts. */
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
  assertHook(hook);
  return connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: `hook/before-edit/${hook.id}`,
    setup(api) {
      api.addMutationGuard({
        id: hook.id,
        async guard({ resources }, { cwd, toolCallId, intent = "edit", signal }) {
          const context = {
            cwd,
            intent,
            ...(toolCallId !== undefined && { toolCallId }),
            ...(signal !== undefined && { signal }),
          };
          const paths = resources.map(({ source, existed }) => ({
            resourceSource: source,
            existed,
          }));
          const result = hook.pathsOnly
            ? await hook.run({ ...context, resources: paths })
            : await hook.run({
                ...context,
                resources: resources.map(({ source, existed, before, after, changes }) => ({
                  resourceSource: source,
                  existed,
                  before,
                  after,
                  changes,
                })),
              });
          return result.decision === "allow"
            ? { kind: "accepted" }
            : {
                kind: "rejected",
                rejection: {
                  code: "MUTATION_REJECTED",
                  reason: result.reason,
                  message: `Edit blocked by hook ${hook.id}: ${result.reason}`,
                  effect: "not-applied",
                },
              };
        },
      });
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
