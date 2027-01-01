import type { SourceContext, TextSource } from "pi-agent-ide/api/source";
import { parseTaskAddress, type TaskAddress } from "./address.ts";
import { syncSummary } from "./format.ts";
import { resourceFailure, type TaskState, type TaskStateCall } from "./service.ts";
import { NEW_TASK_FORM, taskError } from "./task-error.ts";

const HELP = `task:// gives the tasks of the project and their memory.

task://                      the list of tasks, newest first. Filters: ?status=Todo&label=Bug&assignee=me&limit=20
task://?query=words          all titles and descriptions with the words, as address:line:text
task://new                   write a JSON object with title, description, status and labels here to create a task
task://LPT-12                the card, the sections, the latest milestones and comments
task://LPT-12/title          also /status, /labels, /assignee and /description
task://LPT-12/comments       all comments. Write a new one to /comments/new
task://LPT-12/state          a section of the memory. findings, deviations, verification and other names work too
task://LPT-12/state/history  its versions, such as task://LPT-12/state/v3
task://LPT-12/milestones     the log. Write a new milestone to /milestones/new

read, edit and write work with the texts. A project without a task service has only the memory.
docs:task-memory tells what belongs into each section.
`;

/** The `task://` addresses: cards, sections, milestones and comments on the providers of the project. */
export function taskSource(state: TaskState): TextSource {
  /** Shows a failure with the address in its canonical form and with a public code. */
  const answer = async <T>(
    source: string,
    { cwd, signal }: SourceContext,
    run: (call: TaskStateCall, address: TaskAddress) => Promise<T>,
  ): Promise<T> => {
    const address = parseTaskAddress(source);
    if (!address) throw taskError("TASK_MEMORY_INVALID_ADDRESS", source);
    try {
      return await run({ cwd, signal }, address);
    } catch (error) {
      throw resourceFailure(error, address.source);
    }
  };
  return {
    scheme: "task://",
    example: "task://LPT-12/description",
    help: HELP,
    read: (source, context) =>
      answer(source, context, (call, address) => textOf(state, call, address)),
    write: (source, text, before, context) =>
      answer(source, context, (call, address) => write(state, call, address, text, before)),
  };
}

const WRITE_TARGET_HINT: Partial<Record<TaskAddress["kind"], string>> = {
  "milestone-new": "Write the milestone text here to add it to the issue's milestone log.",
  sync: "Write to this resource to mirror the issue's pending task memory to Linear now.",
  "task-new": NEW_TASK_FORM,
  "comment-new": "Write the comment text here to add it to the task.",
};

/** The text of an address. A section and a field count as seen, so a later write can replace them. */
async function textOf(
  state: TaskState,
  call: TaskStateCall,
  address: TaskAddress,
): Promise<string> {
  if (address.kind === "overview") return state.overview(call, address.identifier);
  if (address.kind === "history") return state.history(call, address);
  if (address.kind === "version") return state.version(call, address);
  if (address.kind === "milestones") return state.milestones(call, address.identifier);
  if (address.kind === "section")
    return (await state.readSection(call, address, { observe: true })).body;
  if (address.kind === "list") return state.cards.list(call, address);
  if (address.kind === "comments")
    return state.cards.comments(call, address.identifier, address.source);
  if (address.kind === "field")
    return (await state.cards.readField(call, address, { observe: true })).text;
  return WRITE_TARGET_HINT[address.kind] ?? "";
}

/** Saves a text or runs the action of the address. Returns the address of what it created. */
async function write(
  state: TaskState,
  call: TaskStateCall,
  address: TaskAddress,
  text: string,
  before: string | undefined,
): Promise<string | undefined> {
  const { source } = address;
  switch (address.kind) {
    case "section": {
      if (before === undefined) await state.writeWhole(call, address, text);
      else {
        const current = await state.readSection(call, address, { observe: false });
        if (current.body !== before) throw taskError("TASK_MEMORY_CONFLICT", source);
        await state.saveEdit(call, address, text, current.version);
      }
      return undefined;
    }
    case "field": {
      const { cards } = state;
      let saved: { readonly incomplete?: string };
      if (before === undefined) saved = await cards.writeWhole(call, address, text);
      else {
        const current = await cards.readField(call, address, { observe: false });
        if (current.text !== before) throw taskError("TASK_MEMORY_CONFLICT", source);
        saved = await cards.saveEdit(call, address, text, current.version);
      }
      if (saved.incomplete !== undefined) throw partial(source, source, saved.incomplete);
      return undefined;
    }
    case "task-new": {
      const { task, incomplete } = await state.cards.create(call, source, text);
      const created = `task://${task.id}`;
      if (incomplete !== undefined) throw partial(source, created, incomplete);
      return created;
    }
    case "milestone-new": {
      await state.addMilestone(call, address.identifier, source, text);
      return `task://${address.identifier}/milestones`;
    }
    case "comment-new": {
      await state.cards.addComment(call, address.identifier, source, text);
      return `task://${address.identifier}/comments`;
    }
    case "sync": {
      const report = await state.sync(call, address.identifier);
      if (report !== undefined && report.errors.length > 0)
        throw taskError("TASK_MEMORY_FUNCTION_FAILED", source, {
          effect: "applied",
          reason: syncSummary(address.identifier, report),
        });
      return undefined;
    }
    default: {
      throw taskError("TASK_MEMORY_READ_ONLY", source);
    }
  }
}

/** A script must not go on as if everything was saved. */
function partial(source: string, saved: string, incomplete: string): Error {
  return taskError("TASK_MEMORY_FUNCTION_FAILED", source, {
    effect: "applied",
    reason: `${saved} was saved, but not completely. ${incomplete}`,
  });
}
