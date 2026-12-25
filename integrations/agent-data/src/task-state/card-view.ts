import { AgentDataError } from "#agent-data/errors.ts";
import type { TaskProvider } from "#agent-data/providers.ts";
import type { CardView } from "./format.ts";

/** Why a card could not be shown; the code is safe for the agent to see. */
function problemOf(error: unknown): string {
  if (error instanceof AgentDataError && error.code === "AGENT_DATA_TASK_NOT_FOUND")
    return "No task card: the project's task provider has no such task.";
  const code = error instanceof AgentDataError ? error.code : "AGENT_DATA_REQUEST_FAILED";
  return `Task card unavailable (${code}). The task memory below is still current.`;
}

/**
 * The card and latest comments of a task for its overview, or undefined when the project's tasks
 * domain stays with the Linear extension. A failing task provider never hides the task memory.
 */
export async function readCardView(
  tasks: TaskProvider | undefined,
  identifier: string,
): Promise<CardView | undefined> {
  if (!tasks) return undefined;
  const [task, comments] = await Promise.allSettled([
    tasks.get(identifier),
    tasks.comments(identifier),
  ]);
  if (task.status === "rejected") return { comments: [], problem: problemOf(task.reason) };
  return {
    task: task.value,
    comments: comments.status === "fulfilled" ? comments.value : [],
    ...(comments.status === "rejected" ? { problem: problemOf(comments.reason) } : {}),
  };
}
