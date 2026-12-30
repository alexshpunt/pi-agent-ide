import type { Diagnostic, IdeTool, ToolContext } from "#src/toolchain/types.ts";

export const IDE_PROTOCOL = "pi-agent-ide" as const;

export const IDE_API_VERSION = 5 as const;

export const IDE_CORE_READY_EVENT = "pi-agent-ide/core/ready" as const;

export const IDE_PLUGIN_REGISTER_EVENT = "pi-agent-ide/plugin/register" as const;

export interface IdeCoreReady {
  readonly protocol: typeof IDE_PROTOCOL;
  readonly apiVersion: typeof IDE_API_VERSION;
}

/** One source's result. Ready means complete; snapshot has no completion guarantee, even if empty. */
export interface IdeDiagnosticReport {
  /** Actual reporting tool name; defaults to the registered source ID when omitted. */
  readonly source?: string;
  readonly status: "ready" | "snapshot" | "unversioned" | "unavailable";
  readonly diagnostics: readonly Diagnostic[];
  readonly reason?: string;
  /**
   * An unavailable check for a passing reason, such as no free language server: the next read
   * checks again.
   */
  readonly transient?: boolean;
}

/** Current state of one source, including checks still in progress. */
export interface IdeDiagnosticResult {
  readonly source: string;
  readonly status: IdeDiagnosticReport["status"] | "pending";
  readonly diagnostics: readonly Diagnostic[];
  readonly reason?: string;
  readonly transient?: boolean;
}

/** File text and diagnostics read together, so diagnostic coordinates share a source snapshot. */
export interface IdeDiagnosticSnapshot {
  readonly filePath: string;
  readonly content: string;
  readonly results: readonly IdeDiagnosticResult[];
}

/** A revision-bound check. Stop work when aborted; publish may deliver later source updates. */
export interface IdeDiagnosticContext extends ToolContext {
  readonly content: string;
  readonly signal: AbortSignal;
  readonly publish: (report: IdeDiagnosticReport) => void;
}

/** A read-only producer. It must never fix or otherwise write the file. */
export interface IdeDiagnosticSource {
  readonly id: string;
  diagnose(filePath: string, context: IdeDiagnosticContext): Promise<IdeDiagnosticReport>;
  /** Other files that an edit can break. The core checks them with this source after the edited file. */
  affectedFiles?(filePath: string, edit: IdeEditedText): Promise<readonly IdeAffectedFile[]>;
}

/** The text of a file around one or more edits. */
export interface IdeEditedText extends ToolContext {
  readonly before: string;
  readonly after: string;
  readonly signal: AbortSignal;
}

/** A file that uses what an edit changed. */
export interface IdeAffectedFile {
  readonly filePath: string;
  /**
   * Names that the edit removed and that this file still has in its text. Only errors about them
   * can come from the edit. Omitted when the file uses a changed declaration.
   */
  readonly removedNames?: readonly string[];
}

/** Choose immediate snapshots or bounded completed checks; omit mode for ordinary reads. */
export interface IdeDiagnosticReadContext extends ToolContext {
  readonly mode?: "snapshot" | "complete";
  readonly signal?: AbortSignal;
}
/** Claim source snapshots for diagnostics; undefined leaves the source to another reader. */
export interface IdeDiagnosticFileReader {
  readonly id: string;
  readText(
    source: string,
    context: ToolContext & { readonly signal?: AbortSignal },
  ): Promise<string | undefined>;
}
/** Services available while an IDE plugin registers tools and diagnostics. */
export interface IdePluginApi {
  addTool(tool: IdeTool): void;
  /** Registers background diagnostics shared by notifications and diagnostic reads. */
  addDiagnosticSource(source: IdeDiagnosticSource): void;
  /** Register an owner reader after successful plugin setup; unclaimed URIs never become local files. */
  addDiagnosticFileReader(reader: IdeDiagnosticFileReader): void;
  /** Reuses current results or starts checks, with bounded waiting and explicit readiness. */
  readDiagnostics(
    filePath: string,
    context: IdeDiagnosticReadContext,
  ): Promise<IdeDiagnosticSnapshot>;
}

export interface IdePlugin {
  readonly protocol: typeof IDE_PROTOCOL;
  readonly apiVersion: typeof IDE_API_VERSION;
  readonly id: string;
  readonly setup: (api: IdePluginApi) => void | Promise<void>;
}

export interface IdePluginRegistrationRequest {
  readonly plugin: IdePlugin;
  accept(registration: Promise<void>): void;
}

export function isIdeCoreReady(value: unknown): value is IdeCoreReady {
  return (
    isUnknownRecord(value) &&
    value.protocol === IDE_PROTOCOL &&
    value.apiVersion === IDE_API_VERSION
  );
}

export function isIdePlugin(value: unknown): value is IdePlugin {
  return (
    isUnknownRecord(value) &&
    value.protocol === IDE_PROTOCOL &&
    value.apiVersion === IDE_API_VERSION &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.setup === "function"
  );
}

export function isIdePluginRegistrationRequest(
  value: unknown,
): value is IdePluginRegistrationRequest {
  return isUnknownRecord(value) && isIdePlugin(value.plugin) && typeof value.accept === "function";
}

/** Return whether an unknown value can be inspected as a keyed object. */
function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
