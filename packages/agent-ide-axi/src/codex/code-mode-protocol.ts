import { fromJSON, type PackageDefinition } from "@grpc/proto-loader";
import type { ServiceDefinition } from "@grpc/grpc-js";

/**
 * The part of the protocol `codex.code_mode.v1` that the host needs. Codex starts scripts with it and
 * runs its own tools for them. The numbers are from the file `codex.code_mode.v1.proto` of Codex.
 */
type Fields = Readonly<Record<string, readonly [number, string]>>;

const text = (id: number) => [id, "string"] as const;
const number = (id: number) => [id, "uint64"] as const;
const bytes = (id: number) => [id, "bytes"] as const;

const OUTCOME: Fields = {
  cell_id: text(1),
  yielded: [3, "Empty"],
  terminated: [4, "Empty"],
  completed: [5, "Completed"],
  code_mode_host_duration_ns: number(6),
};

const MESSAGES: Readonly<Record<string, Fields>> = {
  Empty: {},
  ToolName: { name: text(1), namespace: text(2) },
  OpenSessionRequest: {},
  SessionEvent: {
    opened: [1, "SessionOpened"],
    tool_call_cancelled: [2, "ToolCallCancelled"],
    cell_closed: [5, "CellClosed"],
  },
  SessionOpened: { session_id: text(1) },
  ToolCallCancelled: { invocation_id: text(1) },
  CellClosed: {
    execution_id: text(1),
    cell_id: text(2),
    final_tool_call_sequence: number(3),
  },
  SessionRequest: { session_id: text(1) },
  ToolCall: {
    session_id: text(1),
    execution_id: text(2),
    cell_id: text(3),
    invocation_id: text(4),
    runtime_tool_call_id: text(5),
    tool_name: [6, "ToolName"],
    tool_kind: [7, "uint32"],
    input_json: bytes(8),
    sequence: number(9),
  },
  CompleteToolCallRequest: {
    session_id: text(1),
    invocation_id: text(2),
    succeeded: [3, "ToolCallSucceeded"],
    failed: [4, "ToolCallFailed"],
  },
  ToolCallSucceeded: { output_json: bytes(1) },
  ToolCallFailed: { message: text(1) },
  ToolDefinition: {
    name: text(1),
    tool_name: [2, "ToolName"],
    description: text(3),
    kind: [4, "uint32"],
    input_schema_json: bytes(5),
    output_schema_json: bytes(6),
  },
  ExecuteRequest: {
    session_id: text(1),
    execution_id: text(2),
    tool_call_id: text(3),
    source: text(4),
    enabled_tools: [5, "repeated ToolDefinition"],
    yield_time_ms: number(6),
    max_output_tokens: number(7),
  },
  ExecuteEvent: { started: [1, "ExecutionStarted"], outcome: [2, "ExecutionOutcome"] },
  ExecutionStarted: { execution_id: text(1), cell_id: text(2) },
  ExecutionOutcome: { ...OUTCOME, content_items: [2, "repeated ContentItem"] },
  Completed: { error_text: text(1) },
  ContentItem: { text: [1, "TextContent"], image: [2, "ImageContent"] },
  TextContent: { text: text(1) },
  ImageContent: { image_url: text(1) },
  WaitRequest: {
    session_id: text(1),
    cell_id: text(2),
    wait_id: text(3),
    yield_time_ms: number(4),
  },
  WaitResponse: { live_cell: [1, "ExecutionOutcome"], missing_cell: [2, "ExecutionOutcome"] },
  CancelWaitRequest: { session_id: text(1), wait_id: text(2) },
  YieldObservationRequest: { session_id: text(1), execution_id: text(2), wait_id: text(3) },
  TerminateRequest: { session_id: text(1), cell_id: text(2) },
};

/** The request, the answer, and whether the answer is a stream. */
const METHODS = {
  OpenSession: ["OpenSessionRequest", "SessionEvent", true],
  CloseSession: ["SessionRequest", "Empty", false],
  SubscribeToToolCalls: ["SessionRequest", "ToolCall", true],
  CompleteToolCall: ["CompleteToolCallRequest", "Empty", false],
  Execute: ["ExecuteRequest", "ExecuteEvent", true],
  Wait: ["WaitRequest", "WaitResponse", false],
  YieldObservation: ["YieldObservationRequest", "Empty", false],
  CancelWait: ["CancelWaitRequest", "Empty", false],
  Terminate: ["TerminateRequest", "WaitResponse", false],
} as const;

export type Method = keyof typeof METHODS;

export interface ToolDefinition {
  /** The name for scripts. */
  readonly name: string;
  readonly tool_name: { readonly name: string; readonly namespace?: string };
  readonly description?: string;
  readonly kind?: number;
  readonly input_schema_json?: Buffer;
  readonly output_schema_json?: Buffer;
}

/** A field with an empty value is missing. */
export interface ExecuteRequest {
  readonly session_id: string;
  readonly execution_id: string;
  readonly tool_call_id: string;
  readonly source?: string;
  readonly enabled_tools?: readonly ToolDefinition[];
  readonly yield_time_ms?: number;
  readonly max_output_tokens?: number;
}

export interface WaitRequest {
  readonly session_id: string;
  readonly cell_id: string;
  readonly wait_id: string;
  readonly yield_time_ms?: number;
}

export interface CompleteToolCallRequest {
  readonly session_id: string;
  readonly invocation_id: string;
  readonly succeeded?: { readonly output_json: Buffer };
  readonly failed?: { readonly message?: string };
}

export type ContentItem =
  | { readonly text: { readonly text: string } }
  | { readonly image: { readonly image_url: string } };

export type ExecutionOutcome = {
  readonly cell_id: string;
  readonly content_items: readonly ContentItem[];
  readonly code_mode_host_duration_ns: number;
} & (
  | { readonly yielded: object }
  | { readonly terminated: object }
  | { readonly completed: { readonly error_text?: string } }
);

const PACKAGE = "codex.code_mode.v1";

/** The service for the library of gRPC. */
export function codeModeService(): ServiceDefinition {
  const messages = Object.entries(MESSAGES).map(([name, fields]) => [
    name,
    { fields: typed(fields) },
  ]);
  const methods = Object.entries(METHODS).map(
    ([name, [requestType, responseType, responseStream]]) => [
      name,
      { requestType, responseType, responseStream },
    ],
  );
  const service = { CodeModeHost: { methods: Object.fromEntries(methods) as object } };
  const nested = { ...(Object.fromEntries(messages) as object), ...service };
  const definition: PackageDefinition = fromJSON(
    { nested: { [PACKAGE]: { nested } } } as Parameters<typeof fromJSON>[0],
    { keepCase: true, longs: Number, arrays: false, defaults: false },
  );
  return definition[`${PACKAGE}.CodeModeHost`] as ServiceDefinition;
}

function typed(fields: Fields): Record<string, object> {
  return Object.fromEntries(
    Object.entries(fields).map(([name, [id, type]]) => {
      const one = type.replace(/^repeated /u, "");
      return [name, { id, type: one, ...(one !== type && { rule: "repeated" }) }];
    }),
  );
}
