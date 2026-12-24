import type { NameCaptures } from "./name-captures.ts";
import { ResultPanel } from "pi-agent-tool-ui";
import {
  formatSymbolSelector,
  parseCodeViewReference,
  resolveCodeViewPath,
} from "pi-agent-ide/api/code-view";
import {
  NAVIGATION_TIMEOUT_MS,
  toolTimeLeftMs,
  type ResolvedResultTargets,
} from "pi-agent-resource";
import {
  currentScope,
  renderSearchMatches,
  selectionData,
  type SearchPluginApi,
  type SearchRequest,
  type SearchResolver,
  type SearchSelectionMatch,
} from "pi-agent-search/api/search";
import path from "node:path";
import { requiredValue } from "pi-agent-invariant";
import {
  readLspFileGraph,
  readLspSymbolGraph,
  resolveLspDeclaration,
  type LspGraph,
} from "./lsp/code-views.ts";
import { coverageNotes, mergeCoverage, type ClangCoverage } from "./lsp/clang-coverage.ts";
import { missingSourcesNotes } from "./lsp/missing-sources.ts";
import { takeServerNotices } from "./lsp/server-notices.ts";
import type { LspManager } from "./lsp/manager.ts";
import {
  searchSymbols,
  type SkippedSymbol,
  type SymbolHit,
  type WorkspaceSymbolCandidateLimit,
} from "./lsp/symbol-search.ts";
import {
  KEPT_DOCUMENTS_MS,
  keepDocumentsForRepeat,
  withLspDocuments,
} from "./lsp/document-leases.ts";
import { retryWhileSourceChanges, sourceChanged } from "./lsp/source-changes.ts";
import { lspRangeMatch } from "./lsp/range-match.ts";
import { assertLspLines } from "./lsp/line-breaks.ts";
import { withNavigationDeadline } from "./lsp/navigation.ts";
import { createTextDocument, type TextDocument } from "pi-agent-text";

/** Options the `lsp_search` tool passes in `SearchRequest.options.lsp`; their presence selects this resolver. */
export interface LspSearchOptions {
  /** Workspace symbol names to find. */
  readonly query?: string;
  /** Follow symbols found inside the path scope to references outside it. */
  readonly references?: boolean;
  /** `file#selector`: the exact declaration as an editable selection. */
  readonly declaration?: string;
  /** `file` or `file#selector`: incoming and outgoing calls and references. */
  readonly calls?: string;
}

/**
 * Time kept before a call's deadline to answer with what a search found: to cancel the server
 * request, register the matches and format them.
 */
const ANSWER_MARGIN_MS = 3_000;

type ManagerFor = (cwd: string, source?: string, signal?: AbortSignal) => Promise<LspManager>;

type Payload = PayloadBody & {
  /** What the agent should know about the servers behind this result, such as a restart. */
  readonly notices?: readonly string[];
};

type PayloadBody =
  | {
      readonly mode: "symbols";
      readonly sessionId: string;
      readonly hits: readonly SymbolHit[];
      readonly complete: boolean;
      /** Why C/C++ references can be missing. */
      readonly coverage?: ClangCoverage;
      /** Files the server reported places in that no longer exist. */
      readonly missing?: readonly string[];
      readonly skipped?: readonly SkippedSymbol[];
      readonly candidateLimits?: readonly WorkspaceSymbolCandidateLimit[];
      /** What the search had not looked at when its time ran out. */
      readonly unfinished?: string;
      /** The documents of this unfinished search stay open, so repeating it goes on. */
      readonly resumable?: boolean;
      readonly references: boolean;
      readonly data: unknown;
    }
  | {
      readonly mode: "declaration";
      readonly nameTarget?: string;
      readonly sessionId: string;
      readonly selector: string;
      readonly match: SearchSelectionMatch;
      readonly data: unknown;
    }
  | {
      readonly mode: "calls";
      readonly text: string;
      /** References, callers and callees as registered selections, for scripts. */
      readonly data: unknown;
    };

function lspOptions(request: SearchRequest): LspSearchOptions | undefined {
  const value = request.options?.lsp;
  return typeof value === "object" && value !== null ? value : undefined;
}

/** Language-server queries the resolver runs; tests can supply faithful implementations. */
export interface LspSearchBackend {
  readonly resolveLspDeclaration: typeof resolveLspDeclaration;
  readonly readLspFileGraph: typeof readLspFileGraph;
  readonly readLspSymbolGraph: typeof readLspSymbolGraph;
  readonly searchSymbols: typeof searchSymbols;
}

const defaultBackend: LspSearchBackend = {
  resolveLspDeclaration,
  readLspFileGraph,
  readLspSymbolGraph,
  searchSymbols,
};

/** Language-server discovery, declarations and call graphs as shared source targets. */
export function createLspSearchResolver(
  managerFor: ManagerFor,
  registerSelection: SearchPluginApi["registerSelection"],
  backend: LspSearchBackend = defaultBackend,
  nameCaptures?: NameCaptures,
): SearchResolver {
  return {
    id: "lsp",
    supportsResultScope: true,
    supportsPathList: true,
    // Workspace symbol backends may read beyond the requested path.
    readResources: (request) => (lspOptions(request) === undefined ? [] : undefined),
    toScriptData(payload) {
      const result = payload as Payload;
      return result.mode === "calls"
        ? { kind: "custom", resolverId: "lsp", value: result.data }
        : result.data;
    },
    tryResolve(request, callerContext) {
      const options = lspOptions(request);
      const navigate =
        options?.calls !== undefined ||
        options?.declaration !== undefined ||
        options?.references === true;
      const withDocuments = async <T>(
        run: (context: typeof callerContext) => Promise<T>,
      ): Promise<T> =>
        withServerNotices(
          await (navigate
            ? withNavigationDeadline(callerContext.signal, (signal) =>
                withLspDocuments(() => run({ ...callerContext, signal })),
              )
            : withLspDocuments(() => run(callerContext))),
        );
      // Documents opened for this request close when it finishes.
      return withDocuments(async (context) => {
        // Anchors register only while the file still has the text the server answered for; another
        // process may write it in between, and the search then runs again on the new text.
        const register = async (selection: Parameters<typeof registerSelection>[0]) => {
          try {
            return await registerSelection(selection, context);
          } catch (error) {
            if (error instanceof Error && error.name === "SearchSnapshotChangedError")
              throw sourceChanged(error.message);
            throw error;
          }
        };

        if (options === undefined) return { kind: "not-handled" };
        const modes = [options.query, options.declaration, options.calls].filter(
          (value) => value !== undefined,
        );
        if (modes.length !== 1)
          return {
            kind: "failed",
            error: new Error("Pass exactly one of query, declaration or calls."),
          };

        if (options.calls !== undefined) {
          const reference = parseCodeViewReference(`graph:${options.calls}`, "graph");
          if (reference === undefined) throw new Error("calls requires a file path.");
          const filePath = resolveCodeViewPath(reference.path, context.cwd);
          const selector = reference.selector;
          const graph = async (signal?: AbortSignal) => {
            const manager = await managerFor(context.cwd, filePath, signal);
            const found =
              selector === undefined
                ? await backend.readLspFileGraph(manager, filePath, context.cwd, signal)
                : await backend.readLspSymbolGraph(
                    manager,
                    filePath,
                    selector,
                    context.cwd,
                    signal,
                  );
            return { text: found.text, complete: found.complete, ...graphMatches(found) };
          };
          // References, callers and callees each register their own selection, so each match
          // gets an id and the references' selection stands for the whole graph.
          const lists = ["references", "incoming", "outgoing"] as const;
          const { text, data } = await retryWhileSourceChanges(async () => {
            const found = await graph(context.signal);
            const sessions: Awaited<ReturnType<typeof register>>[] = [];
            for (const list of lists)
              sessions.push(
                await register({
                  request,
                  matches: found[list],
                  complete: found.complete,
                  contents: found.contents,
                  refresh: (signal) =>
                    withLspDocuments(async () => {
                      const next = await graph(signal);
                      return {
                        matches: next[list],
                        complete: next.complete,
                        contents: next.contents,
                      };
                    }),
                }),
              );
            const [references, incoming, outgoing] = lists.map((list, index) => {
              const session = requiredValue(sessions[index]);
              return selectionData(session.matches, found.complete, session.id, session);
            });
            return {
              text: found.text,
              data: {
                target: requiredValue(sessions[0]).target,
                complete: found.complete,
                matches: references,
                incoming,
                outgoing,
              },
            };
          }, context.signal);
          return { kind: "resolved", payload: { mode: "calls", text, data } satisfies Payload };
        }

        if (options.declaration !== undefined) {
          const reference = options.declaration.includes("#")
            ? parseCodeViewReference(`graph:${options.declaration}`, "graph")
            : undefined;
          if (reference?.selector === undefined)
            throw new Error("declaration requires file#selector, such as src/app.ts#App/start.");
          const filePath = resolveCodeViewPath(reference.path, context.cwd);
          const selector = reference.selector;
          const resolve = async (signal?: AbortSignal) => {
            const manager = await managerFor(context.cwd, filePath, signal);
            const found = await backend.resolveLspDeclaration(
              manager,
              filePath,
              selector,
              context.cwd,
              signal,
            );
            // Keep only the declaration text, not the whole file it was cut from. The file text
            // is used once to register or refresh the anchor and is not retained.
            return {
              match: structuredClone(declarationMatch(found.source, found.content, found.range)),
              name: lspRangeMatch(
                found.source,
                createTextDocument(found.source, found.content),
                found.selectionRange,
              ),
              contents: new Map([[found.source, found.content]]),
            };
          };
          const { match, session, captured } = await retryWhileSourceChanges(async () => {
            const { match, name, contents } = await resolve(context.signal);
            const names = await register({
              request,
              matches: [name],
              complete: true,
              contents,
              refresh: async () => {
                throw new Error("Name captures cannot refresh; repeat lsp_search.");
              },
            });
            nameCaptures?.register([names.target, ...(names.matchTargets ?? [])], {
              source: filePath,
              selector,
            });
            const captured = selectionData(names.matches, true, undefined, names);
            const session = await register({
              request,
              matches: [match],
              complete: true,
              // The text the declaration was found in: a second read could find another
              // session's write and no longer fit it.
              contents,
              refresh: (signal) =>
                withNavigationDeadline(signal, (refreshSignal) =>
                  withLspDocuments(async () => {
                    const next = await resolve(refreshSignal);
                    return { matches: [next.match], complete: true, contents: next.contents };
                  }),
                ),
            });
            return { match, session, captured };
          }, context.signal);
          return {
            kind: "resolved",
            payload: {
              mode: "declaration",
              sessionId: session.id,
              selector: options.declaration,
              match,
              nameTarget: captured.target,
              data: {
                ...selectionData(session.matches, true, session.id, session),
                matches: selectionData(session.matches, true, session.id, session).matches.map(
                  (match) => ({
                    ...match,
                    captures: { name: captured.matches },
                  }),
                ),
              },
            } satisfies Payload,
          };
        }

        const query = (options.query ?? "").trim();
        if (query.length === 0)
          return { kind: "failed", error: new Error("query must not be empty") };
        const references = options.references === true;
        const initialScope = context.scope;
        const groupScope = async (
          scope: ResolvedResultTargets | undefined,
          signal?: AbortSignal,
        ) => {
          const groups = new Map<
            LspManager,
            { targets: ResolvedResultTargets["targets"][number][]; paths: string[] }
          >();
          const group = async (source: string | undefined) => {
            const manager = await managerFor(context.cwd, source, signal);
            const found = groups.get(manager) ?? { targets: [], paths: [] };
            groups.set(manager, found);
            return found;
          };
          if (scope === undefined) {
            if (request.paths === undefined) await group(request.path);
            for (const source of request.paths ?? []) (await group(source)).paths.push(source);
            return groups;
          }
          for (const target of scope.targets) (await group(target.source)).targets.push(target);
          return groups;
        };
        const initialGroups = await groupScope(initialScope, context.signal);
        // A server's workspace can be another folder than the session's, such as a project
        // outside it, so every path reaches it resolved against the session folder.
        const fromSession = (source: string) => resolveCodeViewPath(source, context.cwd);
        const limit = request.limit ?? 100;
        // A refresh, such as for an all-anchor after other edits, finds the scope in the current
        // text first, like text and AST search; the scope as first resolved is stale by then. A
        // write while the server answers needs no new request: the backend follows the scope's
        // region to the text it reads its hits from.
        const collect = async (signal?: AbortSignal, refresh = false, budget?: AbortSignal) => {
          const scope = refresh ? await currentScope(context, signal) : initialScope;
          const groups = refresh ? await groupScope(scope, signal) : initialGroups;
          const hits: SymbolHit[] = [];
          // The text each source's hits were mapped onto, so their anchors register from it.
          const contents = new Map<string, string>();
          // Two language servers can read one file at different times, around another session's
          // write. Such a file has no single text for its hits; the registration then reads it.
          const conflicting = new Set<string>();
          let complete = scope?.complete ?? true;
          const coverages: (ClangCoverage | undefined)[] = [];
          const missing = new Set<string>();
          const skipped = new Map<string, SkippedSymbol>();
          const candidateLimits = new Map<string, WorkspaceSymbolCandidateLimit>();
          const unfinished: string[] = [];
          let whileLoading = false;
          for (const [manager, { targets, paths }] of groups) {
            const found = await backend.searchSymbols(
              query,
              manager.workspaceRoot,
              limit,
              signal,
              {
                ...(request.path === undefined ? {} : { path: fromSession(request.path) }),
                ...(request.paths === undefined ? {} : { paths: paths.map(fromSession) }),
                ...(request.include === undefined ? {} : { include: request.include }),
                ...(request.exclude === undefined ? {} : { exclude: request.exclude }),
                ...(references ? { navigation: "references" as const } : {}),
                ...(budget === undefined ? {} : { budget }),
                ...(scope === undefined
                  ? {}
                  : { resultScope: { targets, complete: scope.complete } }),
              },
              manager,
            );
            hits.push(...found.hits);
            for (const [source, text] of found.contents) {
              const known = contents.get(source);
              if (known === undefined) contents.set(source, text);
              else if (known !== text) conflicting.add(source);
            }
            complete = complete && found.complete;
            coverages.push(found.coverage);
            for (const cap of found.candidateLimits ?? [])
              candidateLimits.set(JSON.stringify([cap.server, cap.limit]), cap);
            for (const source of found.missing ?? []) missing.add(source);
            for (const candidate of found.skipped ?? [])
              skipped.set(JSON.stringify([candidate.source, candidate.name]), candidate);
            whileLoading ||= found.whileLoading === true;
            if (found.unfinished !== undefined)
              unfinished.push(
                groups.size > 1
                  ? `in ${manager.workspaceRoot}: ${found.unfinished}`
                  : found.unfinished,
              );
          }
          for (const source of conflicting) contents.delete(source);
          // The search session keeps these hits and its refresh closure for as long as its anchors
          // live. A copy keeps only the matched text, not each file the text was cut from. The
          // file texts are used once to register or refresh the anchors and are not retained.
          const coverage = mergeCoverage(coverages);
          return {
            ...structuredClone({
              hits: hits.slice(0, limit),
              complete: complete && hits.length <= limit,
              ...(coverage && { coverage }),
              ...(candidateLimits.size > 0 && { candidateLimits: [...candidateLimits.values()] }),
              ...(unfinished.length > 0 && { unfinished: unfinished.join("; "), whileLoading }),
              ...(missing.size > 0 && { missing: [...missing].sort() }),
              ...(skipped.size > 0 && {
                skipped: [...skipped.values()].sort(
                  (a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name),
                ),
              }),
            }),
            contents,
          };
        };
        let attempts = 0;
        // Ends before the call's deadline, so a slow server costs the rest of the search and not
        // what it already found.
        const timeLeft = Math.min(
          toolTimeLeftMs() ?? Infinity,
          navigate ? NAVIGATION_TIMEOUT_MS : Infinity,
        );
        const budget = new AbortController();
        const budgetTimer =
          timeLeft === Infinity
            ? undefined
            : setTimeout(() => budget.abort(), Math.max(0, timeLeft - ANSWER_MARGIN_MS));
        const { found, session } = await retryWhileSourceChanges(async () => {
          // A later attempt finds the scope in the current text, like a refresh.
          const { contents, ...found } = await collect(
            context.signal,
            attempts++ > 0,
            budgetTimer === undefined ? undefined : budget.signal,
          );
          const session = await register({
            request,
            matches: found.hits,
            complete: found.complete,
            // The text the hits were mapped onto: a second read could find another session's
            // write and no longer fit them.
            contents,
            refresh: (signal) =>
              withLspDocuments(async () => {
                const next = await collect(signal, true);
                return { matches: next.hits, complete: next.complete, contents: next.contents };
              }),
          });
          return { found, session };
        }, context.signal).finally(() => clearTimeout(budgetTimer));
        // A search cut by its own time budget keeps its documents for a repeat; one that the
        // user cancelled closes them like any other.
        const kept =
          found.unfinished !== undefined &&
          context.signal?.aborted !== true &&
          keepDocumentsForRepeat();
        const resumable = kept && found.whileLoading === true;
        const data = selectionData(session.matches, found.complete, session.id, session);
        return {
          kind: "resolved",
          payload: {
            mode: "symbols",
            sessionId: session.id,
            hits: found.hits,
            complete: found.complete,
            ...(found.coverage && { coverage: found.coverage }),
            ...(found.missing && { missing: found.missing }),
            ...(found.candidateLimits && { candidateLimits: found.candidateLimits }),
            ...(found.skipped && { skipped: found.skipped }),
            ...(found.unfinished !== undefined && {
              unfinished: found.unfinished,
              ...(resumable && { resumable }),
            }),
            references,
            data: {
              ...data,
              ...(found.unfinished !== undefined && {
                notices: unfinishedNotes(found.unfinished, resumable),
              }),
              ...(found.candidateLimits && { candidateLimits: found.candidateLimits }),
              ...(found.skipped && { skipped: found.skipped }),
              matches: data.matches.map((match, index) => ({
                ...match,
                role: found.hits[index]?.role,
                symbol: found.hits[index]?.symbol,
              })),
            },
          } satisfies Payload,
        };
      });
    },
    renderResult(result, options, theme) {
      const data = result.details as Payload & { cwd: string };
      if (data.mode === "calls")
        return new ResultPanel(
          {
            summary: data.text.split("\n", 1)[0] ?? "Calls",
            rows: data.text
              .split("\n")
              .slice(1)
              .map((text) => ({ kind: "note" as const, text })),
          },
          theme,
          options.expanded,
        );
      if (data.mode === "declaration")
        return renderSearchMatches(
          [data.match],
          true,
          theme,
          options.expanded,
          data.cwd,
          [],
          [data.selector],
        );
      return renderSearchMatches(
        data.hits,
        data.complete,
        theme,
        options.expanded,
        data.cwd,
        [
          ...(data.references ? ["LSP reference navigation · may leave input scope"] : []),
          ...unfinishedNotes(data.unfinished),
          ...coverageNotes(data.coverage, (source) => displaySource(source, data.cwd)),
          ...candidateLimitNotes(data.candidateLimits),
          ...missingSourcesNotes(data.missing ?? [], (source) => displaySource(source, data.cwd)),
          ...skippedSymbolNotes(data.skipped, (source) => displaySource(source, data.cwd)),
        ],
        data.hits.map((hit) => `${hit.role} ${hit.symbol.name}`),
      );
    },
    format(payload, context) {
      const result = payload as Payload;
      const display = (source: string) => displaySource(source, context.cwd);
      // The rendered graph needs only its text; the selections stay out of the saved session.
      if (result.mode === "calls")
        return {
          content: [{ type: "text", text: [result.text, ...(result.notices ?? [])].join("\n") }],
          details: { mode: "calls", text: result.text, notices: result.notices },
        };
      if (result.mode === "declaration") {
        const { match } = result;
        // A selection ending at column 0 of the next line ends on the line before it.
        const end = match.endLineNumber ?? match.lineNumber;
        const lastLine = end > match.lineNumber && match.endColumn === 0 ? end - 1 : end;
        return {
          content: [
            {
              type: "text",
              text: [
                `SEARCH#${result.sessionId}:1:match ${display(match.source)}:${match.lineNumber}-${lastLine} declaration ${result.selector}`,
                match.matchedText.replace(/\r?\n$/u, ""),
                ...(result.nameTarget
                  ? [
                      `capture name: ${result.nameTarget} · replace this capture to rename through LSP; replacing the declaration edits only its text.`,
                    ]
                  : []),
                ...(result.notices ?? []),
              ].join("\n"),
            },
          ],
          details: { ...result, cwd: context.cwd },
        };
      }
      const heading = result.references
        ? "LSP reference navigation (may leave input scope)"
        : "LSP symbols inside scope";
      const nothing =
        result.unfinished !== undefined
          ? "No symbols found in what was searched."
          : result.skipped
            ? "No resolvable symbols found."
            : "No symbols found.";
      const lines =
        result.hits.length === 0
          ? [nothing]
          : result.hits.slice(0, 100).map(
              (hit, index) =>
                `SEARCH#${result.sessionId}:${index + 1}:match ${display(hit.source)}:${hit.lineNumber}:${hit.startColumn + 1} ${hit.role} ${hit.symbol.name} · ${
                  // A definition names the selector of its declaration, which tells overloads apart.
                  hit.role === "definition" && hit.symbol.selector !== undefined
                    ? `selector ${display(hit.symbol.source)}#${formatSymbolSelector(hit.symbol.selector)}`
                    : `declared at ${display(hit.symbol.source)}:${hit.symbol.range.startLine}:${hit.symbol.range.startColumn + 1}`
                }`,
            );
      if (result.complete && result.hits.length)
        lines.unshift(`SEARCH#${result.sessionId}:all:match selects all exact symbol matches.`);
      if (result.hits.length > 100) lines.push("Preview shortened; full source targets retained.");
      lines.push(...unfinishedNotes(result.unfinished, result.resumable));
      lines.push(...coverageNotes(result.coverage, display));
      lines.push(...candidateLimitNotes(result.candidateLimits));
      lines.push(...missingSourcesNotes(result.missing ?? [], display));
      lines.push(...skippedSymbolNotes(result.skipped, display));
      lines.push(...(result.notices ?? []));
      return {
        content: [{ type: "text", text: [heading, ...lines].join("\n") }],
        details: { ...result, cwd: context.cwd },
      };
    },
  };
}

/**
 * Servers that restarted or made this request wait say so next to its result: the notices queued
 * while the request ran go into a resolved payload.
 */
function withServerNotices<T>(outcome: T): T {
  const notices = takeServerNotices();
  if (notices.length === 0 || typeof outcome !== "object" || outcome === null) return outcome;
  const attempt = outcome as { kind?: unknown; payload?: unknown };
  if (attempt.kind !== "resolved" || typeof attempt.payload !== "object") return outcome;
  return { ...outcome, payload: { ...attempt.payload, notices } };
}

function unfinishedNotes(unfinished: string | undefined, resumable = false): string[] {
  if (unfinished === undefined) return [];
  // Only a server that keeps the search's documents open goes on loading between the calls.
  const next = resumable
    ? `The language server goes on loading for ${KEPT_DOCUMENTS_MS / 1000} s: run the same search again within that time to continue from here, or narrow path to one folder, or search the text.`
    : "Narrow path to one folder, or search the text.";
  return [`Search ran out of time. Not searched: ${unfinished}. ${next}`];
}

function candidateLimitNotes(limits: readonly WorkspaceSymbolCandidateLimit[] = []): string[] {
  return limits.map(
    ({ server, limit }) =>
      `${server} reached its workspace symbol limit (${limit}) before scope filtering. Try a narrower query.`,
  );
}

/** Show why coverage is incomplete without letting a large index reply dominate the preview. */
function skippedSymbolNotes(
  skipped: readonly SkippedSymbol[] | undefined,
  display: (source: string) => string,
): string[] {
  if (!skipped?.length) return [];
  const limit = 8;
  const shown = skipped
    .slice(0, limit)
    .map(({ name, source }) => `${name} in ${display(source)}`)
    .join(", ");
  const more = skipped.length > limit ? ` (and ${skipped.length - limit} more)` : "";
  return [`Skipped symbols with no declaration anchor: ${shown}${more}.`];
}

/** A source as the result names it: relative to the workspace, or its ssh:// URI. */
function displaySource(source: string, cwd: string): string {
  return source.startsWith("ssh://") ? source : path.relative(cwd, source);
}

/**
 * A graph's places as selections: each reference exactly, each caller and callee as its whole
 * declaration. The file texts are used to cut the matches and are not retained by them.
 */
function graphMatches(graph: LspGraph) {
  const textOf = (source: string) => requiredValue(graph.contents.get(source));
  const documents = new Map<string, TextDocument>();
  const documentOf = (source: string) => {
    const document = documents.get(source) ?? createTextDocument(source, textOf(source));
    documents.set(source, document);
    return document;
  };
  const declarations = (locations: LspGraph["incoming"]) =>
    locations.map(({ source, range }) =>
      structuredClone(declarationMatch(source, textOf(source), range)),
    );
  return {
    references: graph.references.map(({ source, range }) =>
      structuredClone(lspRangeMatch(source, documentOf(source), range)),
    ),
    incoming: declarations(graph.incoming),
    outgoing: declarations(graph.outgoing),
    contents: graph.contents,
  };
}

/**
 * Select the complete lines of an LSP range (zero-based lines), including the final line ending,
 * so deleting or moving a declaration does not leave an empty line behind.
 */
function declarationMatch(
  source: string,
  content: string,
  range: {
    readonly start: { readonly line: number };
    readonly end: { readonly line: number };
  },
): SearchSelectionMatch {
  assertLspLines(content);
  // Only LF ends a line: a CRLF line's text keeps its CR, as the editor's line does.
  const lines = content.split("\n");
  const starts = [0];
  for (const line of lines) starts.push((starts.at(-1) ?? 0) + line.length + 1);
  const first = range.start.line;
  const hasNextLine = range.end.line + 1 < lines.length;
  // Without a following line, the selection ends at the end of the last declaration line.
  const endLine = hasNextLine ? range.end.line + 1 : range.end.line;
  const endColumn = hasNextLine ? 0 : (lines[range.end.line] ?? "").length;
  const from = starts[first] ?? content.length;
  const to = Math.min(content.length, (starts[endLine] ?? content.length) + endColumn);
  return {
    source,
    lineNumber: first + 1,
    startColumn: 0,
    ...(endLine === first ? {} : { endLineNumber: endLine + 1 }),
    endColumn,
    matchedText: content.slice(from, to),
    lineText: lines[first] ?? "",
  };
}
