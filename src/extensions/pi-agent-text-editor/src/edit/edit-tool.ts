import type { JsonValue } from "@earendil-works/pi-ai";
import { fileURLToPath } from "node:url";

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ResourceError, withProviderReason } from "pi-agent-resource";
import { textConvention } from "pi-agent-text";
import { Container } from "@earendil-works/pi-tui";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

import {
  applyDocumentEdits,
  documentEdits,
  documentVersion,
  workspaceEditSchema,
} from "#src/api/workspace-edit.ts";
import type { FileMutationBatchResult, FileMutationResult } from "#src/api/mutation-result.ts";
import type { TextEditorCore } from "#src/core/text-editor-core.ts";
import { saveFiles } from "./save-files.ts";
import { savedReport } from "./saved-report.ts";
import type { ScriptEdits } from "./script-edits.ts";
import type { SeenFiles } from "./seen-files.ts";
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

/** What the model sees: the function itself is in the description, not the requests it sends. */
const shownSchema = Type.Object({});

const description =
  'Global function edit(path, text => newText): changes a file with your JavaScript function. Example: await edit("src/a.ts", text => text.replace("oldName", "newName")). To create a file or replace all of its text: await write("src/new.ts", text). Pass a list of paths to change several files together or not at all: edit([a, b], ([a, b]) => [newA, newB]). It also applies the WorkspaceEdit that lsp returns: edit(change).';

/** The tool behind the script functions `edit` and `write`. It answers in the sandbox protocol. */
export function createEditTool(
  core: TextEditorCore,
  scripts: ScriptEdits,
  seen: SeenFiles,
): ToolDefinition<TSchema, FileMutationBatchResult> {
  return {
    name: "edit",
    label: "Edit",
    description,
    parameters: shownSchema,
    exposure: "codemode",
    renderShell: "self",
    renderCall(...call) {
      return core.editRenderer()?.renderCall?.(...call) ?? new Container();
    },
    renderResult(...shown) {
      return core.editRenderer()?.renderResult?.(...shown) ?? new Container();
    },
    async execute(id, input: unknown, signal, _onUpdate, { cwd }) {
      if (!Value.Check(editSchema, input)) throw new Error(description);
      const open = (paths: readonly string[]) => openTexts(core, paths, cwd, signal);
      if (input.open !== undefined) return replyWith(await open(input.open));
      if (input.write !== undefined) {
        const written = await writeToAddress(core, input.path, input.write, signal, cwd);
        return replyWith(written ?? (await open([input.path])));
      }
      if (input.unchanged !== undefined) {
        scripts.noteUnchanged(id, input.unchanged);
        return replyWith({ saved: true }, { changed: false });
      }
      const files =
        input.workspaceEdit === undefined
          ? input.files
          : await workspaceEditFiles(input.workspaceEdit, open);
      if (files === undefined) throw new Error(description);
      if (!Array.isArray(files)) return replyWith(files);
      if (files.length === 0) return replyWith({ saved: true });

      const outcome = await scripts.run(id, signal, (active) =>
        saveFiles(core, seen, files, { cwd, ...(active && { signal: active }) }),
      );
      if ("saved" in outcome)
        return replyWith(
          { saved: true },
          { results: outcome.saved, text: savedReport(outcome.saved, cwd) },
        );
      const current = await open(files.map(({ path }) => path));
      const stale = "opened" in current && differs(files, current.opened);
      return replyWith({ failed: outcome.failed, stale }, { text: outcome.failed });
    },
  };
}

/**
 * Saves the text through the source that owns the address, such as `task://new`. Undefined when no
 * source does, so the path is a file.
 */
async function writeToAddress(
  core: TextEditorCore,
  path: string,
  text: string,
  signal: AbortSignal | undefined,
  cwd: string,
): Promise<EditReply | undefined> {
  const writer = core.addressWriterOf(path);
  if (writer === undefined) return undefined;
  try {
    const address = await writer.write(path, text, { cwd, ...(signal && { signal }) });
    return { saved: true, ...(address !== undefined && { address }) };
  } catch (error) {
    if (!(error instanceof ResourceError)) throw error;
    const reason = withProviderReason(error.message, error);
    return { failed: error.effect === "not-applied" ? `${reason} Nothing was written.` : reason };
  }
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
  let opened: readonly OpenedText[] = [];
  const outcome = await core.editTexts(paths, { cwd, ...(signal && { signal }) }, (snapshots) => {
    opened = paths.map((path) => {
      const { content = "", existed = true } = snapshots.get(path) ?? {};
      return { path, text: textConvention(content).open(content), exists: existed };
    });
    return { texts: new Map() };
  });
  return outcome.kind === "completed"
    ? { opened }
    : { failed: withProviderReason(outcome.failure.message, outcome.failure.cause) };
}

function differs(files: NonNullable<EditParameters["files"]>, current: readonly OpenedText[]) {
  return files.some((file: ChangedText, index) => current[index]?.text !== file.before);
}

function replyWith(
  reply: EditReply,
  {
    results = [],
    text = "opened" in reply ? "Opened." : "Saved.",
    changed = !("opened" in reply),
  }: {
    readonly results?: readonly FileMutationResult[];
    readonly text?: string;
    readonly changed?: boolean;
  } = {},
): AgentToolResult<FileMutationBatchResult> {
  return {
    content: [{ type: "text", text }],
    // The person sees only the requests that changed something.
    details: { results: [...results], ...(!changed && { effect: "not-applied" }) },
    structuredContent: {
      status: "success",
      data: { reply: { ...reply } as JsonValue },
      errors: [],
    },
    // The sandbox function reads the reply. The person sees a failed call.
    ...("failed" in reply && { isError: true }),
  };
}
