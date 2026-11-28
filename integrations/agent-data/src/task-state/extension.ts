import { readFile } from "node:fs/promises";
import os from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAgentDocumentation } from "pi-agent-ide/api/documentation";
import { connectReadPlugin, READ_API_VERSION, READ_PROTOCOL } from "pi-agent-ide/api/read";
import { ResourceError } from "pi-agent-ide/api/resource";
import {
  connectTextEditorPlugin,
  TEXT_EDITOR_API_VERSION,
  TEXT_EDITOR_PROTOCOL,
} from "pi-agent-ide/api/text-editor";
import { connectSearchPlugin, SEARCH_API_VERSION, SEARCH_PROTOCOL } from "pi-agent-ide/api/search";
import { isTaskSource } from "./address.ts";
import {
  createEditorResolver,
  createReadResolver,
  createSearchResolver,
  executeWrite,
  inputRecord,
  isTaskWrite,
  isWholeTaskObjectCall,
} from "./resources.ts";
import { TaskState } from "./service.ts";
import { createStoreResolver } from "./stores.ts";

/**
 * Registers the `task://` resources: task state sections and milestones on the providers the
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
      triggers: ["read", "write", "replace", "insert", "delete"].map((tool) => ({
        tool,
        resourcePrefixes: ["task://"],
      })),
    },
  ]);

  await Promise.all([
    connectSearchPlugin(pi, {
      protocol: SEARCH_PROTOCOL,
      apiVersion: SEARCH_API_VERSION,
      id: "task-memory",
      setup(api) {
        api.addResolver({ priority: -200, resolver: createSearchResolver(state) });
        api.describe(
          "Search task:// for tasks of the project's task provider by words in title and description; narrow with task://?status=...&label=....",
        );
      },
    }),
    connectReadPlugin(pi, {
      protocol: READ_PROTOCOL,
      apiVersion: READ_API_VERSION,
      id: "task-memory",
      setup(api) {
        api.addResolver({ priority: -200, resolver: createReadResolver(state) });
        api.describe({
          path: "task://<TASK> — a task's memory, such as task://LPT-12; task://<TASK>/<section> — one section, such as state or findings.",
        });
      },
    }),
    connectTextEditorPlugin(pi, {
      protocol: TEXT_EDITOR_PROTOCOL,
      apiVersion: TEXT_EDITOR_API_VERSION,
      id: "task-memory",
      setup(api) {
        api.addResolver({ priority: -200, resolver: createEditorResolver(state) });
        api.tool("write").addSemanticHandler({
          matches: isTaskWrite,
          execute: (context, value) =>
            executeWrite(state, { cwd: context.cwd, signal: context.signal }, inputRecord(value)),
        });
        for (const tool of ["delete", "move"] as const)
          api.tool(tool).addSemanticHandler({
            matches: isWholeTaskObjectCall,
            execute(_context, value) {
              const input = inputRecord(value);
              const source = isTaskSource(input.path) ? input.path : String(input.target);
              throw new ResourceError(
                tool === "delete"
                  ? "TASK_MEMORY_DELETE_UNSUPPORTED"
                  : "TASK_MEMORY_MOVE_UNSUPPORTED",
                source,
                "not-applied",
              );
            },
          });
        api.describe(
          "Edit task://<TASK>/<section> like a file. Write task://<TASK>/milestones/new to add a milestone and task://<TASK>/sync to mirror to Linear now. With a task provider, task://<TASK>/title, status, labels, assignee, description and comments are fields too; task://new creates a task and task:// lists tasks.",
        );
      },
    }),
  ]);
  return state;
}
