import { fileURLToPath } from "node:url";

import type {
  AgentToolResult,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { withProviderReason } from "pi-agent-resource";
import { textConvention } from "pi-agent-text";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

import type { TextPreEditState } from "#src/api/edit-pipeline.ts";
import type { TextMutationToolRegistration } from "#src/api/mutation-tool.ts";
import {
  applyDocumentEdits,
  documentEdits,
  documentVersion,
  workspaceEditSchema,
} from "#src/api/workspace-edit.ts";
import {
  guardWholeFileWrite,
  type FileWriteObservations,
} from "#src/core/file-write-observations.ts";
import { structuredMutation } from "#src/core/structured-result.ts";
import type { TextEditorCore } from "#src/core/text-editor-core.ts";
import { executeTextMutation } from "#src/core/text-mutation.ts";
import { textChangesBetween } from "./edit-text.ts";
import type { ChangedText, EditReply, OpenedText } from "./sandbox-edit.ts";

/** The requests that the sandbox function sends; scripts call `edit(path, text => newText)`. */
export const editSchema = Type.Object(
  {
    path: Type.String(),
    open: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    write: Type.Optional(Type.String()),
    files: Type.Optional(
      Type.Array(
        Type.Object(
          {
            path: Type.String({ minLength: 1 }),
            before: Type.String(),
            after: Type.String(),
            exists: Type.Boolean(),
            blind: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
        { minItems: 1 },
      ),
    ),
    unchanged: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    workspaceEdit: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);
type EditParameters = Static<typeof editSchema>;

/** What a source reports after it saved a text itself. */
const actionSchema = Type.Object({ source: Type.String() });

/** A failed mutation that wrote nothing. */
const refusalSchema = Type.Object({
  data: Type.Object({ effect: Type.Literal("not-applied") }),
  errors: Type.Array(Type.Object({ message: Type.String() }), { minItems: 1 }),
});

/** What the model sees: the function itself is in the description, not the requests it sends. */
const shownSchema = Type.Object({});

export const editMutationTool: TextMutationToolRegistration<typeof editSchema> = {
  name: "edit",
  description:
    'Global function edit(path, text => newText): changes a file with your JavaScript function. Example: await edit("src/a.ts", text => text.replace("oldName", "newName")). To create a file or replace all of its text: await write("src/new.ts", text). Pass a list of paths to change several files together or not at all: edit([a, b], ([a, b]) => [newA, newB]). It also applies the WorkspaceEdit that lsp returns: edit(change).',
  parameters: editSchema,
  source: { field: "path" },
  anchors: [],
  mutate() {
    throw new Error("Call edit(path, text => newText) in Codemode.");
  },
};

/** Plans the file changes that a script function returned. */
export function planScriptEdit(
  state: TextPreEditState,
  observations: FileWriteObservations,
): TextPreEditState {
  if (!Value.Check(editSchema, state.input) || state.input.files === undefined) return state;
  const files = state.input.files;
  return {
    ...state,
    // The sandbox runs the function again on fresh text, so waiting here cannot help.
    sourceChangeRetry: {
      delaysMs: [],
      start: () => AbortSignal.timeout(0),
      exhaustedMessage: () => "The file changed while it was being edited.",
    },
    planEdit: () =>
      Promise.resolve({
        files: files.map((file) => ({
          source: file.path,
          expectedContent: file.before,
          changes: textChangesBetween(file.before, file.after),
          rebase(current) {
            const convention = textConvention(current);
            return convention.open(current) === file.before
              ? textChangesBetween(current, convention.save(file.after))
              : undefined;
          },
          mayBeMissing: !file.exists,
          ...(file.blind && { checkSnapshot: refuseUnseenChanges(observations) }),
        })),
      }),
  };
}

/** A function that ignores the text may not discard changes made since the agent read the file. */
function refuseUnseenChanges(observations: FileWriteObservations) {
  const guard = guardWholeFileWrite(observations, undefined);
  return async (...snapshot: Parameters<typeof guard>): Promise<string | undefined> =>
    (await guard(...snapshot)) === undefined
      ? undefined
      : "The file changed after you read it, and this call replaces all of its text. Read it again, or use edit(path, text => newText).";
}

/** Adds the opening of files to the generated mutation tool and answers in the sandbox protocol. */
export function createEditTool<TDetails>(
  core: TextEditorCore,
  mutation: ToolDefinition<TSchema, TDetails>,
): ToolDefinition<TSchema, TDetails> {
  const execute = async (
    ...[id, input, signal, onUpdate, context]: Parameters<typeof mutation.execute>
  ): Promise<AgentToolResult<unknown>> => {
    if (!Value.Check(editSchema, input)) throw new Error(editMutationTool.description);
    const open = (paths: readonly string[]) => openTexts(core, paths, context.cwd, signal);
    if (input.open !== undefined) return replyWith(await open(input.open));
    if (input.write !== undefined) {
      const written = await writeToAddress(core, input.path, input.write, signal, context);
      return written ?? replyWith(await open([input.path]));
    }
    if (input.unchanged !== undefined)
      return replyWith({ saved: true }, undefined, input.unchanged);
    const files =
      input.workspaceEdit === undefined
        ? input.files
        : await workspaceEditFiles(input.workspaceEdit, open);
    if (files === undefined) throw new Error(editMutationTool.description);
    if (!Array.isArray(files)) return replyWith(files);
    if (files.length === 0) return replyWith({ saved: true });

    const request = { path: input.path, files };
    const result = await mutation.execute(id, request, signal, onUpdate, context);
    if (!isFailure(result)) return replyWith({ saved: true }, result);

    const failed = failureOf(result);
    const current = await open(files.map(({ path }) => path));
    const stale = "opened" in current && differs(files, current.opened);
    return replyWith({ failed, stale }, result);
  };
  return Object.defineProperties({} as ToolDefinition<TSchema, TDetails>, {
    ...Object.getOwnPropertyDescriptors(mutation),
    parameters: { value: shownSchema, enumerable: true, configurable: true, writable: true },
    exposure: { value: "codemode", enumerable: true, configurable: true, writable: true },
    execute: { value: execute, enumerable: true, configurable: true, writable: true },
  });
}

/**
 * Saves the text through the source that owns the address, such as `task://new`. Undefined when no
 * source does, so the path is a file.
 */
async function writeToAddress(
  core: TextEditorCore,
  path: string,
  content: string,
  signal: AbortSignal | undefined,
  context: ExtensionContext,
): Promise<AgentToolResult<unknown> | undefined> {
  const input = { path, content };
  const write = core.getMutationTools().find(({ name }) => name === "write");
  if (write === undefined || core.getSemanticMutationHandler(write.name, input) === undefined)
    return undefined;

  const saved = await executeTextMutation(core, write, input, signal, context);
  const result = structuredMutation(saved, write.name);
  if (isFailure(result)) return replyWith({ failed: failureOf(result) }, result);
  const action = saved.details.metadata?.semanticAction;
  const created = Value.Check(actionSchema, action) && action.source !== path;
  return replyWith({ saved: true, ...(created && { address: action.source }) }, result);
}

/** The new texts of the files that a language server wants to change, or the reason to refuse. */
async function workspaceEditFiles(
  workspaceEdit: unknown,
  open: (paths: readonly string[]) => Promise<EditReply>,
): Promise<NonNullable<EditParameters["files"]> | EditReply> {
  const refuse = (message: string): EditReply => ({ failed: `${message} Nothing was written.` });
  if (!Value.Check(workspaceEditSchema, workspaceEdit)) {
    const [problem] = Value.Errors(workspaceEditSchema, workspaceEdit);
    return refuse(
      `This is not a WorkspaceEdit with text edits: ${problem?.instancePath} ${problem?.message}.`,
    );
  }
  const documents = documentEdits(workspaceEdit).map((document) => ({
    ...document,
    path: pathOfUri(document.textDocument.uri),
  }));
  const reply = await open(documents.map(({ path }) => path));
  if (!("opened" in reply)) return reply;

  const files: NonNullable<EditParameters["files"]> = [];
  for (const [index, { path, textDocument, edits }] of documents.entries()) {
    const file = reply.opened[index];
    if (!file?.exists) return refuse(`${path} does not exist.`);
    const version = textDocument.version ?? undefined;
    if (version !== undefined && version !== documentVersion(file.text))
      return refuse(`${path} changed after the language server answered. Send the request again.`);
    let after: string;
    try {
      after = applyDocumentEdits(file.text, edits);
    } catch (error) {
      return refuse(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (after !== file.text)
      files.push({ path, before: file.text, after, exists: true, blind: false });
  }
  return files;
}

function pathOfUri(uri: string): string {
  return uri.startsWith("file://") ? fileURLToPath(uri) : uri;
}

async function openTexts(
  core: TextEditorCore,
  paths: readonly string[],
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<EditReply> {
  const existing = new Map<string, boolean>();
  const outcome = await core.editTexts(
    paths.map((source) => ({
      source,
      read: true,
      allowReadFailure: "missing",
      checkSnapshot: (snapshot) => {
        existing.set(source, snapshot.existed);
        return Promise.resolve(undefined);
      },
    })),
    { cwd, intent: "edit", ...(signal !== undefined && { signal }) },
    (texts) => ({
      changes: new Map(),
      result: paths.map((path): OpenedText => {
        const text = texts.get(path) ?? "";
        return {
          path,
          text: textConvention(text).open(text),
          exists: existing.get(path) ?? true,
        };
      }),
      resourceEffect: true,
    }),
  );
  return outcome.kind === "completed"
    ? { opened: outcome.result }
    : { failed: withProviderReason(outcome.failure.message, outcome.failure.cause) };
}

function differs(files: NonNullable<EditParameters["files"]>, current: readonly OpenedText[]) {
  return files.some((file: ChangedText, index) => current[index]?.text !== file.before);
}

function replyWith(
  reply: EditReply,
  result?: AgentToolResult<unknown>,
  unchanged: readonly string[] = [],
): AgentToolResult<unknown> {
  return {
    content: result?.content ?? [{ type: "text", text: "opened" in reply ? "Opened." : "Saved." }],
    details: result?.details ?? {},
    structuredContent: { status: "success", data: { reply, unchanged }, errors: [] },
  } as AgentToolResult<unknown>;
}

function isFailure(result: AgentToolResult<unknown>): boolean {
  const record: unknown = result.structuredContent;
  return (
    result.isError === true ||
    (record !== null &&
      typeof record === "object" &&
      "status" in record &&
      record.status !== "success")
  );
}

/** The reasons alone when nothing was written, and otherwise the complete report. */
function failureOf(result: AgentToolResult<unknown>): string {
  const outcome: unknown = result.structuredContent;
  if (Value.Check(refusalSchema, outcome)) {
    const reasons = new Set(outcome.errors.map(({ message }) => message));
    return `${[...reasons].join("\n")} Nothing was written.`;
  }
  return result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}
