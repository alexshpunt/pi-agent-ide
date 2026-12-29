import { readFile } from "node:fs/promises";
import os from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAgentDocumentation } from "pi-agent-ide/api/documentation";
import { registerSource } from "pi-agent-ide/api/source";
import { TaskState } from "./service.ts";
import { taskSource } from "./source.ts";
import { createStoreResolver } from "./stores.ts";

/**
 * Registers the `task://` resources: task cards, sections and milestones on the providers the
 * project config chooses. Which provider serves a call depends on the call's working directory.
 */
export async function registerTaskState(pi: ExtensionAPI): Promise<TaskState> {
  let session = "unstarted";
  const state = new TaskState(
    createStoreResolver({ session: () => session }),
    () => `${os.hostname()}/${session}`,
  );
  pi.on("session_start", (_event, context) => {
    session = context.sessionManager.getSessionId();
    state.resetSession();
  });

  connectAgentDocumentation(pi, [
    {
      id: "task-memory",
      description:
        "Task memory: State, Findings and other sections of a task, milestones and the Linear mirror; with a task provider also the task card, comments, and task list and search.",
      markdown: await readFile(new URL("./task-memory.md", import.meta.url), "utf8"),
    },
  ]);

  await registerSource(pi, taskSource(state));
  return state;
}
