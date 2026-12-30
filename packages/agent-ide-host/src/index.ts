import type { ImageContent, JsonValue, TextContent } from "@earendil-works/pi-ai";
import type { Static, TSchema } from "typebox";

/** The channel on which the modules of the IDE find each other, whatever order they load in. */
export interface HostEvents {
  emit(channel: string, data: unknown): void;
  /** Returns the function that ends the subscription. */
  on(channel: string, handler: (data: unknown) => void): () => void;
}

/** Where a tool call or a handler runs. */
export interface HostContext {
  readonly cwd: string;
  readonly sessionManager: {
    getSessionId(): string;
    /** The entries of the conversation as the model has it now, the oldest first. */
    getBranch(): readonly HostEntry[];
  };
  /** Whether the model waits for a message. */
  isIdle(): boolean;
}

/** An entry of the conversation. A message of `sendMessage` has the type `custom_message`. */
export interface HostEntry {
  readonly type: string;
  readonly customType?: string;
  readonly details?: unknown;
}

/** A tool call before it runs. A handler can change its input. */
export interface HostToolCall {
  readonly toolName: string;
  readonly toolCallId: string;
  /** The call of `codemode` whose script makes this call. */
  readonly parentToolCallId?: string;
  readonly input: Record<string, unknown>;
}

/** The result of a tool call before the model gets it. */
export interface HostToolResult {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly content: (TextContent | ImageContent)[];
  readonly details: unknown;
  readonly structuredContent?: JsonValue;
  readonly isError: boolean;
}

/** The parts of a result that a handler replaces. */
export type HostToolResultChange = Partial<
  Pick<HostToolResult, "content" | "details" | "structuredContent" | "isError">
>;

export interface HostSessionStart {
  readonly reason: "startup" | "reload" | "new" | "resume" | "fork";
}

export interface HostSessionEnd {
  /** After `quit` nothing goes on. Each other reason starts the next session in this process. */
  readonly reason: "quit" | "reload" | "new" | "resume" | "fork";
}

/** Before the model answers a message. A handler writes its sections of the system prompt. */
export interface HostTurnStart {
  readonly systemPromptOptions: {
    sections: Record<string, string>;
    forceSystemPrompt?: string | undefined;
  };
}

/** Who can call a tool. `codemode` is only for scripts, and nobody sees a `hidden` one. */
export type HostToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden";

/** A tool without its look. A program with a screen adds that itself. */
export interface HostTool<TParameters extends TSchema = TSchema, TDetails = unknown> {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  /** One line for the list of tools in the system prompt. */
  readonly promptSnippet?: string;
  readonly promptGuidelines?: string[];
  readonly parameters: TParameters;
  readonly outputSchema?: TSchema;
  readonly exposure?: HostToolExposure;
  readonly namespace?: { readonly name: string; readonly description: string };
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
  execute(
    toolCallId: string,
    parameters: Static<TParameters>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: ToolResult<TDetails>) => void) | undefined,
    context: HostContext,
  ): Promise<ToolResult<TDetails>>;
}

type HandlerResult<T = void> = T | undefined | void | Promise<T | undefined | void>;

/**
 * What the logic of the IDE needs from the program that runs it. The `ExtensionAPI` of Pi satisfies
 * this interface as it is, and a program without Pi implements it itself. Add a member only when
 * the logic uses it, because each one is work for every host.
 */
export interface Host {
  readonly events: HostEvents;
  on(
    event: "session_start",
    handler: (event: HostSessionStart, context: HostContext) => HandlerResult,
  ): () => void;
  /** Runs when the session ends. Release here what the session holds. */
  on(event: "session_shutdown", handler: (event: HostSessionEnd) => HandlerResult): () => void;
  on(
    event: "before_agent_start",
    handler: (
      event: HostTurnStart,
      context: HostContext,
    ) => HandlerResult<{ message?: HostMessage }>,
  ): () => void;
  /** Runs when the model finished its answer, also after an interruption. */
  on(event: "agent_end", handler: () => HandlerResult): () => void;
  /** Runs when the model has no work and no message left. */
  on(
    event: "agent_settled",
    handler: (event: unknown, context: HostContext) => HandlerResult,
  ): () => void;
  /** Runs after a summary took the place of the older messages. */
  on(
    event: "session_compact",
    handler: (event: unknown, context: HostContext) => HandlerResult,
  ): () => void;
  on(
    event: "tool_call",
    handler: (event: HostToolCall, context: HostContext) => HandlerResult,
  ): () => void;
  on(
    event: "tool_result",
    handler: (event: HostToolResult, context: HostContext) => HandlerResult<HostToolResultChange>,
  ): () => void;
  /** Adds a tool, or replaces the one with the same name. */
  registerTool<TParameters extends TSchema, TDetails>(tool: HostTool<TParameters, TDetails>): void;
  getAllTools(): readonly Pick<HostTool, "name" | "description" | "exposure">[];
  /** The names of the tools that the model can call now. */
  getActiveTools(): readonly string[];
  sendMessage(message: HostMessage, delivery?: HostMessageDelivery): void;
  /** Data for the person only. The model does not get it. */
  appendEntry(customType: string, data: unknown): void;
  /** The value of a command-line flag, or `undefined` when nobody registered it. */
  getFlag(name: string): boolean | string | undefined;
}

/** A message that the logic sends to the model outside of a tool result. */
export interface HostMessage {
  /** The kind of the message, for the program that shows it. */
  readonly customType: string;
  readonly content: string;
  /** Whether the person sees it too. */
  readonly display: boolean;
  readonly details?: unknown;
}

export interface HostMessageDelivery {
  /** Whether the message starts the work of an idle agent. */
  readonly triggerTurn?: boolean;
  /** When a busy agent gets it: before its next step, after its work, or with the next message. */
  readonly deliverAs?: "steer" | "followUp" | "nextTurn";
}

/** What a tool returns: `content` for the model, `structuredContent` for a script. */
export interface ToolResult<T> {
  content: (TextContent | ImageContent)[];
  details: T;
  structuredContent?: JsonValue;
  isError?: boolean;
}
