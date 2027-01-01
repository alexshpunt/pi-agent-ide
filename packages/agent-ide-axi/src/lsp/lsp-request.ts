import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Diagnostic } from "#src/api/toolchain.ts";
import {
  documentEdits,
  documentVersion,
  workspaceEditSchema,
  type WorkspaceEdit,
} from "pi-agent-text-editor/api/workspace-edit";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import type { LspManagerProvider } from "./manager-provider.ts";
import type { LspClient } from "#src/lsp/servers/client.ts";
import { keepDocumentsForNextRequest, withLspDocuments } from "#src/lsp/servers/document-leases.ts";
import { requestDiagnostics } from "#src/lsp/servers/diagnostics.ts";
import { isMethodNotFound } from "#src/lsp/servers/errors.ts";
import type { LspManager } from "#src/lsp/servers/index.ts";
import { assertLspLines } from "#src/lsp/servers/line-breaks.ts";
import { hasTypeScriptProjectQueries, loadQueryProject } from "#src/lsp/servers/project.ts";
import { retryWhileSourceChanges, sourceChanged } from "#src/lsp/servers/source-changes.ts";
import { DiagnosticSeverity, type LspPosition } from "#src/lsp/servers/types.ts";
import { identifierAt, renameSymbolAt } from "./rename-plan.ts";

const BOM = "\uFEFF";
const IDENTIFIER = /[\p{L}\p{N}_$]+/gu;

const positionSchema = Type.Object({
  line: Type.Integer({ minimum: 0 }),
  character: Type.Integer({ minimum: 0 }),
});

/** The parts of the parameters that we read. The server gets all of them. */
const parametersSchema = Type.Object({
  textDocument: Type.Optional(Type.Object({ uri: Type.String({ minLength: 1 }) })),
  position: Type.Optional(positionSchema),
  item: Type.Optional(Type.Object({ uri: Type.String({ minLength: 1 }) })),
  newName: Type.Optional(Type.String()),
  range: Type.Optional(Type.Object({ start: positionSchema, end: positionSchema })),
  context: Type.Optional(Type.Object({ diagnostics: Type.Optional(Type.Array(Type.Unknown())) })),
});
type Parameters = Static<typeof parametersSchema>;

/** Start, stop and document synchronization: we do it, so a script that asks for it is right. */
const MANAGED =
  /^(?:initialized?|shutdown|exit|\$\/.*|textDocument\/(?:didOpen|didChange|didSave|didClose|willSave))$/u;

/** Fields that the protocol requires and that have one usual value. */
const DEFAULTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  "textDocument/references": { context: { includeDeclaration: true } },
};

export interface LspRequest {
  readonly method: string;
  readonly params?: unknown;
}

interface OpenDocument {
  readonly manager: LspManager;
  readonly client: LspClient;
  readonly uri: string;
  readonly languageId: string;
  readonly source: string;
  readonly content: string;
}

/** Sends requests of a script to the language server that owns the document. */
export class LspRequests {
  /** The last document of a request. A follow-up without a document goes to the same server. */
  private lastSource: string | undefined;

  constructor(private readonly managerFor: LspManagerProvider) {}

  async send(request: LspRequest, cwd: string, signal?: AbortSignal): Promise<unknown> {
    const { method, params = {} } = request;
    if (MANAGED.test(method)) return null;
    if (!Value.Check(parametersSchema, params)) {
      const [problem] = Value.Errors(parametersSchema, params);
      throw new Error(`${method}: params${problem?.instancePath ?? ""} ${problem?.message ?? ""}.`);
    }
    return withLspDocuments(() => {
      // A script seldom stops at one request, and tsserver would load its project again for each.
      keepDocumentsForNextRequest();
      return retryWhileSourceChanges(() => {
        if (method === "workspace/symbol") return this.workspaceSymbols(params, cwd, signal);
        return this.documentRequest(method, params, cwd, signal);
      }, signal);
    });
  }

  /** A project can have several servers, and each knows only the symbols of its language. */
  private async workspaceSymbols(params: Parameters, cwd: string, signal?: AbortSignal) {
    const manager = await this.managerFor(cwd, undefined, signal);
    const clients = await manager.prepareWorkspaceSymbols(cwd, cwd, undefined, signal);
    if (clients.length === 0) throw new Error("No language server here searches for symbols.");
    const answers = await Promise.all(
      clients.map((client) =>
        client.sendRequest<unknown[] | null>("workspace/symbol", params, signal),
      ),
    );
    return answers.flatMap((answer) => answer ?? []);
  }

  private async documentRequest(
    method: string,
    params: Parameters,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const named = params.textDocument?.uri ?? params.item?.uri;
    const source = named === undefined ? this.lastSource : sourceOf(named, cwd);
    if (source === undefined)
      throw new Error(
        `${method} names no document, so its language server is unknown. Add textDocument: { uri } with a file of the project.`,
      );
    const document = await this.open(source, cwd, signal);
    this.lastSource = source;
    const { client, uri, content } = document;
    const { position } = params;

    let result: unknown;
    try {
      if (method === "textDocument/rename" && position !== undefined)
        return await rename(document, position, params.newName, cwd, signal);
      // tsserver answers from the files that it has loaded, so load the whole project first.
      await loadQueryProject(client, uri, signal);
      // Many servers only publish their problems and refuse this request.
      if (method === "textDocument/diagnostic")
        return { kind: "full", items: await currentProblems(document, signal) };
      const version = client.documentVersion(uri);
      result = await client.sendRequest(
        method,
        {
          ...DEFAULTS[method],
          ...params,
          ...(method === "textDocument/codeAction" && {
            context: await codeActionContext(document, params, signal),
          }),
          ...(params.textDocument && { textDocument: { ...params.textDocument, uri } }),
        },
        signal,
      );
      // Another session can change the document in the shared server while it answers.
      if (client.documentVersion(uri) !== version)
        throw sourceChanged(`The document changed during ${method}.`);
    } catch (error) {
      signal?.throwIfAborted();
      if (isMethodNotFound(error))
        throw new Error(`${client.serverId} does not support ${method}.`, { cause: error });
      throw explained(error, method, position && noSymbolAt(content, position, named ?? source));
    }
    const isEmpty = result === null || (Array.isArray(result) && result.length === 0);
    const wrongPlace = position && noSymbolAt(content, position, named ?? source);
    if (isEmpty && wrongPlace) throw new Error(wrongPlace);
    return withCheckableEdits(result, async (edited) => {
      const text =
        client.documentContent(edited) ??
        (await document.manager.readSourceText(fileOf(edited), signal));
      assertLspLines(text);
      return documentVersion(text);
    });
  }

  private async open(source: string, cwd: string, signal?: AbortSignal): Promise<OpenDocument> {
    const manager = await this.managerFor(cwd, source, signal);
    // The script counts characters in a text without the BOM, as edit and read show it.
    const content = withoutBom((await manager.readSourceSnapshot(source, signal)).content);
    const opened = await manager.openFile(source, cwd, "symbols", signal, () =>
      Promise.resolve(content),
    );
    if (opened === null)
      throw new Error(`No language server for ${path.extname(source) || source} files.`);
    return { ...opened, manager, source, content };
  }
}

/**
 * Servers make quick fixes from the problems in the context, and an editor sends those that it
 * shows. A script does not show any, so we add the current problems of the range.
 */
async function codeActionContext(
  document: OpenDocument,
  { context, range }: Parameters,
  signal: AbortSignal | undefined,
): Promise<object> {
  if (context?.diagnostics !== undefined && context.diagnostics.length > 0) return context;
  const known = await currentProblems(document, signal);
  const isBefore = (left: LspPosition, right: LspPosition) =>
    left.line < right.line || (left.line === right.line && left.character < right.character);
  const diagnostics = known.filter(
    (problem) =>
      range === undefined ||
      !(isBefore(problem.range.end, range.start) || isBefore(range.end, problem.range.start)),
  );
  return { ...context, diagnostics };
}

/** The problems of the document as LSP diagnostics, also from a server that only publishes them. */
async function currentProblems(
  { client, uri, languageId, content }: OpenDocument,
  signal: AbortSignal | undefined,
) {
  const answer = await requestDiagnostics(client, uri, languageId, { ...(signal && { signal }) });
  // tsserver reports its problems in a format of its own, which has no LSP diagnostics.
  if (hasTypeScriptProjectQueries(client))
    return answer.diagnostics.map((problem) => typeScriptProblem(problem, content));
  return (client.pulledReport(uri) ?? client.diagnosticPublication(uri))?.diagnostics ?? [];
}

const SEVERITIES = {
  error: DiagnosticSeverity.Error,
  warning: DiagnosticSeverity.Warning,
  info: DiagnosticSeverity.Information,
  hint: DiagnosticSeverity.Hint,
} as const;

/** A TypeScript problem as its language server publishes it; fixes are chosen by the code. */
function typeScriptProblem(problem: Diagnostic, content: string) {
  const start = { line: problem.line - 1, character: problem.column - 1 };
  const end = { ...start, character: start.character + identifierAt(content, start).length };
  return {
    range: { start, end },
    severity: SEVERITIES[problem.severity],
    code: Number(problem.code),
    source: "typescript",
    message: problem.message,
  };
}

async function rename(
  { manager, client, uri, source, content }: OpenDocument,
  position: LspPosition,
  newName: string | undefined,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<WorkspaceEdit> {
  if (newName === undefined || newName.trim() === "")
    throw new Error("The rename needs a newName.");
  const name = identifierAt(content, position);
  const files = await renameSymbolAt(
    cwd,
    signal,
    { manager, client, uri, source, content, position, names: [name, name] },
    newName,
  );
  return {
    documentChanges: files.map((file) => ({
      textDocument: { uri: file.uri, version: documentVersion(file.content) },
      edits: file.edits.map(({ range, newText }) => ({
        range: {
          start: afterBom(file.content, range.start),
          end: afterBom(file.content, range.end),
        },
        newText,
      })),
    })),
  };
}

/** Counts from the first character after the BOM, when the server saw one. */
function afterBom(content: string, { line, character }: LspPosition): LspPosition {
  const hidden = line === 0 && content.startsWith(BOM) ? BOM.length : 0;
  return { line, character: Math.max(0, character - hidden) };
}

function withoutBom(content: string): string {
  return content.startsWith(BOM) ? content.slice(BOM.length) : content;
}

/** Puts versions into the edits of an answer, so that `edit` can see that a file changed later. */
async function withCheckableEdits(
  result: unknown,
  versionOf: (uri: string) => Promise<number>,
): Promise<unknown> {
  if (Array.isArray(result))
    return Promise.all(result.map((item: unknown) => withCheckableEdits(item, versionOf)));
  if (result === null || typeof result !== "object") return result;
  // A code action has its changes in `edit`.
  if ("edit" in result)
    return { ...result, edit: await withCheckableEdits(result.edit, versionOf) };
  if (!("changes" in result || "documentChanges" in result)) return result;
  if (!Value.Check(workspaceEditSchema, result)) return result;
  return {
    ...result,
    changes: undefined,
    documentChanges: await Promise.all(
      documentEdits(result).map(async ({ textDocument, edits }) => ({
        textDocument: { ...textDocument, version: await versionOf(textDocument.uri) },
        edits,
      })),
    ),
  };
}

/** Accepts what the protocol wants and also a path, relative to the working directory. */
function sourceOf(uri: string, cwd: string): string {
  if (uri.startsWith("ssh://")) return uri;
  if (uri.startsWith("file://")) return fileURLToPath(uri);
  if (cwd.startsWith("ssh://")) return new URL(uri, `${cwd.replace(/\/$/u, "")}/`).href;
  return path.resolve(cwd, uri);
}

function fileOf(uri: string): string {
  return uri.startsWith("file://") ? fileURLToPath(uri) : uri;
}

function explained(error: unknown, method: string, reason: string | undefined): Error {
  const message = error instanceof Error ? error.message : String(error);
  return Object.assign(
    new Error(`${method}: ${message}${reason === undefined ? "" : `\n${reason}`}`, {
      cause: error,
    }),
    // The retry of a changed source needs the original code.
    error instanceof Error && "code" in error ? { code: error.code } : {},
  );
}

/** Tells where the names near a position are, if the position itself has none. */
function noSymbolAt(content: string, position: LspPosition, source: string): string | undefined {
  const { line, character } = position;
  // A position directly after a name also selects it.
  if (identifierAt(content, position) !== "") return undefined;
  if (character > 0 && identifierAt(content, { line, character: character - 1 }) !== "")
    return undefined;
  const lines = content.split("\n");
  const nearby = [line - 1, line, line + 1].flatMap((number) => {
    const names = [...(lines[number] ?? "").matchAll(IDENTIFIER)].slice(0, 8);
    return names.length === 0
      ? []
      : [`  line ${number}: ${names.map((name) => `${name[0]} at ${name.index}`).join(", ")}`];
  });
  return [
    `No symbol at line ${line}, character ${character} of ${source}. LSP counts both from 0, and the file has ${lines.length} lines.`,
    ...nearby,
  ].join("\n");
}
