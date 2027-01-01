/**
 * Stable failure codes of agent data providers. A domain layer maps them to the codes its own
 * resources show the agent; a provider never invents other codes.
 */
export const AGENT_DATA_ERROR_CODES = [
  /** The task does not exist. */
  "AGENT_DATA_TASK_NOT_FOUND",
  /** The section version, or the version history, does not exist. */
  "AGENT_DATA_VERSION_NOT_FOUND",
  /** The memory record or catalog does not exist. */
  "AGENT_DATA_RECORD_NOT_FOUND",
  /** The object changed since the version the caller based the change on, or already exists. */
  "AGENT_DATA_CONFLICT",
  /** A move or create would replace an object that exists. */
  "AGENT_DATA_ALREADY_EXISTS",
  /** An identifier, name or field value breaks the rules of the interface. */
  "AGENT_DATA_INVALID_ARGUMENT",
  /** A memory record needs its catalog first. */
  "AGENT_DATA_PARENT_MISSING",
  /** A memory catalog still holds records. */
  "AGENT_DATA_NOT_EMPTY",
  /** Git refused the commit; the files are restored and nothing was saved. */
  "AGENT_DATA_COMMIT_FAILED",
  /** Another process held the store lock for too long; nothing was changed. */
  "AGENT_DATA_LOCK_TIMEOUT",
  /** A stored file cannot be parsed. */
  "AGENT_DATA_CORRUPT_FILE",
  /** The per-project config is invalid. */
  "AGENT_DATA_CONFIG_INVALID",
  /** A service provider has no valid connection settings. */
  "AGENT_DATA_NOT_CONFIGURED",
  /** The service refused the provider's credentials. */
  "AGENT_DATA_UNAUTHORIZED",
  /** The service did not answer; a mutating call may or may not have been applied (see `effect`). */
  "AGENT_DATA_UNAVAILABLE",
  /** The service answered with an error. */
  "AGENT_DATA_REQUEST_FAILED",
  /** The service's mirror function failed. */
  "AGENT_DATA_SERVICE_FAILED",
  /** Another mirror run is in progress; the changes stay queued. */
  "AGENT_DATA_SYNC_BUSY",
] as const;

export type AgentDataErrorCode = (typeof AGENT_DATA_ERROR_CODES)[number];

/** What a failed call did to the data. */
export type AgentDataEffect = "not-applied" | "applied" | "unknown";

/**
 * A failed provider call. `code` is stable and safe to show; `message` is for logs and tests and
 * may name paths, so it must not reach the agent. `advice` is a text that the service wrote for the
 * agent, and it takes the place of the usual reason.
 */
export class AgentDataError extends Error {
  readonly code: AgentDataErrorCode;
  readonly effect: AgentDataEffect;
  readonly advice: string | undefined;

  constructor(
    code: AgentDataErrorCode,
    message: string,
    effect: AgentDataEffect = "not-applied",
    advice?: string,
  ) {
    super(message);
    this.name = "AgentDataError";
    this.code = code;
    this.effect = effect;
    this.advice = advice;
  }
}

export function isAgentDataError(value: unknown): value is AgentDataError {
  return value instanceof AgentDataError;
}
