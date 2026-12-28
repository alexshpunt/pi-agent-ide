import { ResourceError } from "pi-agent-ide/api/resource";

export const MAX_SECTION_LENGTH = 200_000;
export const MAX_MILESTONE_LENGTH = 4000;
/** A query gives complete texts, so more tasks than this are not useful for an agent. */
export const MAX_QUERY_TASKS = 250;

/** How to create a task, for the text of `task://new` and for a refused creation. */
export const NEW_TASK_FORM =
  'Write a JSON object to create a task: {"title": "...", "description": "...", "status": "...", "labels": ["..."], "assignee": "..."}. Only the title is required.';

/** What each failure means for the agent, and what it can do next. */
const REASONS = {
  TASK_INVALID_FIELD: "The value is not valid for this field",
  TASK_ISSUE_NOT_FOUND: "There is no task with this identifier",
  TASK_MEMORY_COMMIT_FAILED:
    "The local folder refused the change. Read the address again and retry once",
  TASK_MEMORY_CONFIG_INVALID: "The agent data config of the project is not valid. Tell the user",
  TASK_MEMORY_CONFLICT: "Someone changed the text after you read it. Read it again",
  TASK_MEMORY_CORRUPT_FILE: "A stored file cannot be read. Tell the user",
  TASK_MEMORY_DELETE_UNSUPPORTED: "A section cannot be deleted",
  TASK_MEMORY_FAILED: "The call failed. Read the address before you retry",
  TASK_MEMORY_FUNCTION_FAILED: "The service failed. Read the address before you retry",
  TASK_MEMORY_INVALID_ADDRESS:
    "Valid addresses are task://, task://new, task://ID, task://ID/description, task://ID/comments/new, task://ID/milestones/new and task://ID/<section>, such as task://ID/state. A section name has lowercase letters, digits and -",
  TASK_MEMORY_INVALID_MILESTONE: `A milestone has 1 to ${MAX_MILESTONE_LENGTH} characters`,
  TASK_MEMORY_LOCK_TIMEOUT: "Another process used the store for too long. Retry once",
  TASK_MEMORY_MOVE_UNSUPPORTED: "A section cannot be moved",
  TASK_MEMORY_NOT_CONFIGURED: "The store of the project has no valid settings. Tell the user",
  TASK_MEMORY_READ_FIRST: "The address has a text that you did not read. Read it first",
  TASK_MEMORY_READ_ONLY:
    "This address is read-only. Edit the description or a section, or write to comments/new or milestones/new of the task",
  TASK_MEMORY_REQUEST_FAILED:
    "The service answered with an error. Read the address before you retry",
  TASK_MEMORY_TEXT_REQUIRED: "Only text can be written here",
  TASK_MEMORY_TOO_LARGE: `A section has at most ${MAX_SECTION_LENGTH} characters`,
  TASK_MEMORY_UNAUTHORIZED: "The service refused the credentials. Tell the user",
  TASK_MEMORY_UNAVAILABLE: "The service did not answer. Read the address before you retry",
  TASK_MEMORY_VERSION_NOT_FOUND: "This version does not exist. Read the history of the section",
  TASK_PROVIDER_NOT_CONFIGURED:
    "The project has no task provider, so it has only sections and milestones",
  TASK_QUERY_TOO_BROAD: `More than ${MAX_QUERY_TASKS} tasks match. Use more words, or add a filter such as &status=, &label= or &assignee=`,
  TASK_SYNC_BUSY: "Another sync runs. Write to this address again in a minute",
} as const;

export type TaskErrorCode = keyof typeof REASONS;

/** A failure of a `task://` address. The reason tells the agent what to do, so it needs no guide. */
export function taskError(
  code: TaskErrorCode,
  source: string,
  {
    effect = "not-applied",
    reason = REASONS[code],
  }: {
    readonly effect?: ResourceError["effect"];
    readonly reason?: string;
  } = {},
): ResourceError {
  return new ResourceError(code, source, effect, { metadata: { providerReason: reason } });
}
