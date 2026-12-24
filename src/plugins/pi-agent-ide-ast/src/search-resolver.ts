import spawn from "cross-spawn";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { requiredValue } from "pi-agent-invariant";
import type { SearchPluginApi, SearchSelectionMatch } from "pi-agent-search/api/search";

import type { SearchEnvironment, SearchRequest, SearchResolver } from "pi-agent-search/api/search";
import {
  selectionData,
  containsSearchMatch,
  currentScope,
  splitGlobList,
  SearchCaptureGuard,
  SearchCaptureLimitError,
} from "pi-agent-search/api/search";
import {
  readUnchanged,
  verifyResultTargets,
  type FileGenerationReader,
  type ResolvedResultTargets,
  type ResultSourceTarget,
} from "pi-agent-resource";
import { renderSearchResult } from "pi-agent-search-text/rendering";
import {
  mergeUnreadablePaths,
  pathReport,
  readableRoots,
  readEveryRequestedPath,
  unreadableNotice,
  type PathReport,
  type UnreadablePaths,
} from "pi-agent-search-text/unreadable-paths";

import { localAstGrepCommand } from "./ast-grep-binary.ts";
import { wholeStderrLines } from "./ast-grep-stderr.ts";
import { createAstSearchPresentation } from "./search-presentation.ts";

interface AstGrepMatch {
  readonly text: string;
  readonly file: string;
  readonly lines: string;
  readonly language: string;
  readonly range: {
    readonly byteOffset: { readonly start: number; readonly end: number };
    readonly start: { readonly line: number; readonly column: number };
    readonly end: { readonly line: number; readonly column: number };
  };
  readonly metaVariables?: {
    readonly single: Readonly<Record<string, AstCapture>>;
    readonly multi: Readonly<Record<string, readonly AstCapture[]>>;
  };
}

interface AstCapture {
  readonly text: string;
  readonly range: AstGrepMatch["range"];
}

/** Options the `ast_search` tool passes in `SearchRequest.options.ast`; their presence selects this resolver. */
export interface AstSearchOptions {
  readonly pattern?: string;
  /** An ast-grep rule object (the value of `rule:` in a rule file); requires `language`. */
  readonly rule?: Readonly<Record<string, unknown>>;
  readonly language?: string;
  /** `inside` keeps matches within the scope ranges; `enclosing` keeps the innermost match containing each range. */
  readonly relation?: "inside" | "enclosing";
}

const inspectedFileLine = /^sg: entity\|file\|(.+): language=/u;
// ast-grep reports a path it cannot walk as `ERROR: <path>: <error> (os error <n>)` and goes on.
const unreadablePathLine = /^ERROR: (.+?): (.+\(os error \d+\))$/u;

/** What a search past the capture budget can narrow besides its path and globs. */
const narrowedQuery = "the pattern or rule";

function astOptions(request: SearchRequest): AstSearchOptions | undefined {
  const value = request.options?.ast;
  return typeof value === "object" && value !== null ? value : undefined;
}

interface Position {
  readonly line: number;
  readonly column: number;
}
const before = (a: Position, b: Position) =>
  a.line < b.line || (a.line === b.line && a.column <= b.column);

/** For each scope range, keep the smallest match that wholly contains it, once per match. */
function innermostEnclosing<T extends { readonly selection: SearchSelectionMatch }>(
  eligible: readonly T[],
  targets: ResolvedResultTargets["targets"],
): T[] {
  const chosen = new Set<T>();
  for (const target of targets) {
    for (const range of target.ranges) {
      const start = { line: range.start.lineNumber, column: range.start.column };
      const end = { line: range.end.lineNumber, column: range.end.column };
      let best: T | undefined;
      let bestLength = Number.POSITIVE_INFINITY;
      for (const item of eligible) {
        const match = item.selection;
        if (match.source !== target.source) continue;
        const matchStart = { line: match.lineNumber, column: match.startColumn };
        const matchEnd = { line: match.endLineNumber ?? match.lineNumber, column: match.endColumn };
        if (!before(matchStart, start) || !before(end, matchEnd)) continue;
        if (match.matchedText.length < bestLength) {
          best = item;
          bestLength = match.matchedText.length;
        }
      }
      if (best !== undefined) chosen.add(best);
    }
  }
  return eligible.filter((item) => chosen.has(item));
}

/** Search existing AST patterns inside exact source scopes and retain associated capture targets. */
export function createAstSearchResolver(
  registerSelection: SearchPluginApi["registerSelection"],
): SearchResolver {
  return {
    id: "ast",
    supportsResultScope: true,
    supportsPathList: true,
    readResources: (request, context) =>
      astOptions(request) === undefined
        ? []
        : (context.scope?.targets.map((target) => target.source) ??
          request.paths ?? [request.path ?? context.cwd]),
    renderResult: renderSearchResult as SearchResolver["renderResult"],
    async tryResolve(request, context) {
      const options = astOptions(request);
      if (options === undefined) return { kind: "not-handled" };

      const pattern = options.pattern?.trim() ?? "";
      const enclosing = options.relation === "enclosing";

      if (pattern.length === 0 && options.rule === undefined) {
        return { kind: "failed", error: new Error("Pass a pattern or a rule.") };
      }
      if (options.rule !== undefined && (options.language ?? "").trim().length === 0) {
        return { kind: "failed", error: new Error("A rule requires language.") };
      }
      if (enclosing && context.scope === undefined) {
        return {
          kind: "failed",
          error: new Error(
            'relation "enclosing" needs a Read, Search or edit result as path; it returns the innermost match containing each of its ranges.',
          ),
        };
      }

      const owner = (source: string): SearchEnvironment | undefined =>
        context.environmentForSource?.(source) ?? context.environment;
      // Bytes ast-grep parsed, by file, so results and captures map onto the same text even
      // when another process writes the file meanwhile.
      let snapshots = new Map<string, Buffer>();
      // The same bytes as text, converted once per file: every anchor of this search registers
      // from the text its matches were found in, with no second read another writer could change.
      let snapshotTexts = new Map<string, string>();
      // Paths found unreadable while ast-grep walked the requested ones.
      let walked = new Map<string, PathReport>();
      const searchedText = (matches: readonly SearchSelectionMatch[]) => {
        const contents = new Map<string, string>();
        for (const match of matches) {
          if (contents.has(match.source)) continue;
          let text = snapshotTexts.get(match.source);
          if (text === undefined) {
            const bytes = snapshots.get(match.source);
            if (bytes === undefined) continue;
            text = bytes.toString("utf8");
            snapshotTexts.set(match.source, text);
          }
          contents.set(match.source, text);
        }
        return contents;
      };
      // A scope is searched as the text it holds: its ranges are positions in that text, and a
      // file other sessions keep writing has moved on by the time ast-grep would read it.
      const search = async (
        searched: SearchRequest,
        capture: SearchCaptureGuard,
        signal?: AbortSignal,
        scoped?: ResultSourceTarget,
      ) => {
        const environment = owner(searched.path ?? ".");
        const snapshot =
          environment === undefined
            ? await runAstGrepOnSnapshot(pattern, searched, context.cwd, capture, signal, scoped)
            : undefined;
        if (snapshot === undefined) {
          const matches = await runAstGrep(
            pattern,
            searched,
            context.cwd,
            capture,
            signal,
            environment,
            (report) => walked.set(report.path, report),
          );
          // ast-grep read the file itself, so the scope must still describe it.
          if (scoped !== undefined)
            await verifyResultTargets({ targets: [scoped], complete: true }, signal);
          return matches;
        }
        snapshots.set(snapshot.source, snapshot.bytes);
        return snapshot.matches;
      };
      // The first attempt uses the scope as resolved; a retry resolves it again.
      let scope = context.scope;
      const collect = async (signal?: AbortSignal, again = true) => {
        snapshots = new Map();
        snapshotTexts = new Map();
        walked = new Map();
        if (again && scope !== undefined) scope = await currentScope(context, signal);
        // One budget covers every path and scope target of this run, as in text search.
        const capture = new SearchCaptureGuard(narrowedQuery);
        // Matches are appended one at a time: a catch-all pattern returns every node of a file,
        // far more than a spread call can pass as arguments.
        const found: AstGrepMatch[] = [];
        // A scope is searched as the text it holds, and an owner reads its own paths.
        const { paths, unreadable: requested } =
          scope === undefined && context.environment === undefined
            ? await checkRequestedPaths(request, context.cwd)
            : { paths: request.paths, unreadable: undefined };
        if (scope === undefined && paths !== undefined) {
          // Each listed path is searched on its own; a file found under an earlier one counts once.
          const searched = new Set<string>();
          for (const root of paths) {
            signal?.throwIfAborted();
            const files = new Set<string>();
            const read = new Set(snapshots.keys());
            for (const match of await search(
              { ...request, paths: undefined, path: root },
              capture,
              signal,
            )) {
              const file = resolveSource(context.cwd, match.file, owner(match.file));
              if (searched.has(file)) {
                // The earlier path's matches keep the text ast-grep read for them.
                if (!read.has(file)) snapshots.delete(file);
                continue;
              }
              files.add(file);
              found.push(match);
            }
            for (const file of files) searched.add(file);
          }
        } else if (scope === undefined) {
          for (const match of await search(request, capture, signal)) found.push(match);
        } else {
          for (const scoped of scope.targets) {
            signal?.throwIfAborted();
            for (const match of await search(
              { ...request, path: scoped.source },
              capture,
              signal,
              scoped,
            ))
              found.push(match);
          }
        }
        const mapped = found.map((match) => ({
          ...match,
          file: resolveSource(context.cwd, match.file, owner(match.file)),
        }));
        mapped.sort(
          (a, b) =>
            a.file.localeCompare(b.file) ||
            a.range.byteOffset.start - b.range.byteOffset.start ||
            a.range.byteOffset.end - b.range.byteOffset.end,
        );
        const eligible: { raw: AstGrepMatch; selection: SearchSelectionMatch }[] = [];
        for (const match of mapped) {
          const selection = (
            await selectionMatches([match], context.cwd, signal, owner(match.file), snapshots)
          )[0];
          if (selection === undefined) throw new Error("Missing AST selection snapshot");
          if (!enclosing && scope !== undefined && !containsSearchMatch(scope, selection)) continue;
          eligible.push({
            selection,
            raw: {
              ...match,
              range: {
                ...match.range,
                start: { line: selection.lineNumber - 1, column: selection.startColumn },
                end: {
                  line: (selection.endLineNumber ?? selection.lineNumber) - 1,
                  column: selection.endColumn,
                },
              },
            },
          });
        }
        const candidates =
          enclosing && scope !== undefined ? innermostEnclosing(eligible, scope.targets) : eligible;
        const kept = candidates.slice(0, request.limit ?? 100);
        const unreadable = mergeUnreadablePaths(
          requested,
          walked.size === 0
            ? undefined
            : { count: walked.size, first: requiredValue(walked.values().next().value) },
        );
        // The search session keeps this result and its refresh closure for as long as its anchors
        // live. A copy keeps only the matched text, not each file the text was cut from.
        const result = structuredClone({
          raw: kept.map((item) => item.raw),
          matches: kept.map((item) => item.selection),
          complete:
            (scope?.complete ?? true) &&
            candidates.length <= (request.limit ?? 100) &&
            readEveryRequestedPath(unreadable),
        });
        // The text the matches were found in, so registering their anchors and a later refresh
        // need no second read that another writer could change in between. It is used once and
        // not retained.
        return {
          ...result,
          notices: unreadable === undefined ? [] : [unreadableNotice(unreadable, context.cwd)],
          contents: searchedText(result.matches),
        };
      };
      // Anchors register only while the file still has the searched text; another process may
      // write it in between, so search again, with the scope resolved against the new text.
      let attempts = 0;
      const register = async (selection: Parameters<typeof registerSelection>[0]) => {
        try {
          // Every selection of this search, matches and captures alike, registers from the text
          // ast-grep parsed. A second read here would see what another writer did meanwhile.
          return await registerSelection(
            { contents: searchedText(selection.matches), ...selection },
            context,
          );
        } catch (error) {
          if (error instanceof Error && error.name === "SearchSnapshotChangedError")
            throw sourceChanged(error.message);
          throw error;
        }
      };
      const { selected, session, data, captures, captureGroups } = await collectWhileSourceChanges(
        async () => {
          const selected = await collect(context.signal, attempts++ > 0);
          const session = await register({
            request,
            matches: selected.matches,
            complete: selected.complete,
            refresh: collect,
          });
          const data = selectionData(session.matches, selected.complete, session.id, session);
          const captures: Record<string, ReturnType<typeof selectionData>["matches"]>[] = [];
          const captureGroups: Record<string, { target: string; nodes: number }>[] = [];
          for (const raw of selected.raw.slice(0, data.matches.length)) {
            const groups = Object.entries({
              ...Object.fromEntries(
                Object.entries(raw.metaVariables?.single ?? {}).map(([name, node]) => [
                  name,
                  [node],
                ]),
              ),
              // `scan` reports relational rule labels as a `secondary` group; they are not captures.
              ...Object.fromEntries(
                Object.entries(raw.metaVariables?.multi ?? {}).filter(
                  ([name]) => name !== "secondary",
                ),
              ),
            });
            const projected = [];
            const groupsForMatch: Record<string, { target: string; nodes: number }> = {};
            for (const [name, nodes] of groups) {
              for (const node of nodes) {
                if (
                  node.range.byteOffset.start < raw.range.byteOffset.start ||
                  node.range.byteOffset.end > raw.range.byteOffset.end
                )
                  throw new Error("AST capture lies outside its parent match.");
              }
              const matches = await selectionMatches(
                nodes.map((node) => ({ ...raw, ...node })),
                context.cwd,
                context.signal,
                owner(raw.file),
                snapshots,
              );
              const group = await register({
                request,
                matches,
                complete: selected.complete,
                refresh: async () => {
                  throw new Error("Capture snapshots cannot refresh; repeat the AST search.");
                },
              });
              const captured = selectionData(group.matches, selected.complete, undefined, group);
              groupsForMatch[name] = {
                target: requiredValue(captured.target),
                nodes: matches.length,
              };
              projected.push([name, captured.matches] as const);
            }
            captures.push(Object.fromEntries(projected));
            captureGroups.push(groupsForMatch);
          }
          return { selected, session, data, captures, captureGroups };
        },
        context.signal,
      );
      return {
        kind: "resolved",
        payload: {
          data: {
            ...data,
            ...(selected.notices.length === 0 ? {} : { notices: selected.notices }),
            matches: data.matches.map((match, index) => ({ ...match, captures: captures[index] })),
          },
          captureGroups,
          pattern,
          matches: selected.raw.map((match, index) => ({
            ...match,
            selection: selected.matches[index],
          })),
          complete: selected.complete,
          sessionId: session.id,
          presentation: createAstSearchPresentation(
            request.query,
            selected.raw,
            selected.complete,
            context.cwd,
            session.id,
          ),
        },
      };
    },
    toScriptData(payload) {
      return (payload as { readonly data: unknown }).data;
    },
    format(payload) {
      const result = payload as {
        readonly data: {
          matches: { captures?: Record<string, ReturnType<typeof selectionData>["matches"]> }[];
          notices?: readonly string[];
        };
        readonly pattern: string;
        readonly captureGroups: Record<string, { target: string; nodes: number }>[];
        readonly sessionId: string;
        readonly matches: readonly AstGrepMatch[];
        readonly complete: boolean;
        readonly presentation: unknown;
      };
      const notices = result.data.notices ?? [];

      if (result.matches.length === 0) {
        return {
          content: [{ type: "text", text: [...notices, "No AST matches found."].join("\n") }],
          details: result.presentation,
        };
      }

      const lines = result.matches.flatMap((match, index) => {
        const rows = [
          `SEARCH#${result.sessionId}:${index + 1}:match ${match.file}:${match.range.start.line + 1}:${match.range.start.column + 1} ${match.language}`,
          `   ${match.lines.trim()}`,
        ];
        for (const [name, group] of Object.entries(result.captureGroups[index] ?? {})) {
          rows.push(`   capture ${name}: ${group.target} ${group.nodes} node(s)`);
        }
        return rows;
      });

      if (result.complete)
        lines.unshift(`SEARCH#${result.sessionId}:all:match selects all exact AST matches.`);
      lines.unshift(...notices);

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: result.presentation,
      };
    },
  };
}

/**
 * Maps ast-grep byte ranges onto lines and UTF-16 columns of the bytes it searched. A file this
 * reads itself is added to `snapshots`, so one search reads each file once and every match of
 * it describes the same text.
 */
async function selectionMatches(
  matches: readonly AstGrepMatch[],
  cwd: string,
  signal?: AbortSignal,
  environment?: SearchEnvironment,
  snapshots?: Map<string, Buffer>,
): Promise<SearchSelectionMatch[]> {
  const sources = new Map<string, Buffer>();
  for (const match of matches) {
    const source = resolveSource(cwd, match.file, environment);
    if (sources.has(source)) continue;
    const snapshot = snapshots?.get(source);
    if (snapshot !== undefined) {
      sources.set(source, snapshot);
      continue;
    }
    let bytes: Buffer;
    if (environment !== undefined) {
      bytes = Buffer.from(await environment.readText(source, signal));
    } else {
      bytes = await readSearchedSource(source, signal);
    }
    sources.set(source, bytes);
    snapshots?.set(source, bytes);
  }
  return matches.map((match) => {
    const source = resolveSource(cwd, match.file, environment);
    const bytes = sources.get(source);
    if (bytes === undefined) throw new Error("Missing AST source snapshot");
    const { start, end } = match.range.byteOffset;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end > bytes.length ||
      bytes.subarray(start, end).toString("utf8") !== match.text
    )
      throw sourceChanged("AST range does not match its source snapshot. Search again.");
    const starts = lineStarts(bytes);
    const startLine = lineIndexAt(starts, start);
    const endLine = lineIndexAt(starts, end);
    const lineStart = requiredValue(starts[startLine]);
    const nextLine = starts[startLine + 1];
    return {
      source,
      lineNumber: startLine + 1,
      endLineNumber: endLine + 1,
      startColumn: bytes.subarray(lineStart, start).toString("utf8").length,
      endColumn: bytes.subarray(requiredValue(starts[endLine]), end).toString("utf8").length,
      matchedText: match.text,
      // Only LF ends a line: a CRLF line's text keeps its CR, as the editor's line does.
      lineText: bytes
        .subarray(lineStart, nextLine === undefined ? bytes.length : nextLine - 1)
        .toString("utf8"),
    };
  });
}

/**
 * The bytes of a searched file, read so that a write during the read is noticed even when the
 * filesystem timestamps cannot tell. `fileGeneration` is for tests, which supply coarse timestamps.
 */
export async function readSearchedSource(
  source: string,
  signal?: AbortSignal,
  fileGeneration?: FileGenerationReader,
): Promise<Buffer> {
  const read = await readUnchanged(
    source,
    () => readFile(source, { signal }),
    (first, second) => first.equals(second),
    fileGeneration,
  );
  if (read === undefined)
    throw sourceChanged("AST source changed during search. Run the structural query again.");
  return read.value;
}

/** Byte offsets where each line of a searched file starts, computed once per snapshot. */
const lineStartsBySnapshot = new WeakMap<Buffer, readonly number[]>();

function lineStarts(bytes: Buffer): readonly number[] {
  let starts = lineStartsBySnapshot.get(bytes);
  if (starts === undefined) {
    const found = [0];
    for (let index = bytes.indexOf(10); index !== -1; index = bytes.indexOf(10, index + 1))
      found.push(index + 1);
    starts = found;
    lineStartsBySnapshot.set(bytes, starts);
  }
  return starts;
}

/** Zero-based line that contains the byte at `offset`. */
function lineIndexAt(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (requiredValue(starts[middle]) <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * ast-grep reports a missing path only on stderr and still exits as for no matches, so the local
 * paths a search asks for are checked before it runs. `paths` is the listed ones that can be read.
 */
async function checkRequestedPaths(
  request: SearchRequest,
  cwd: string,
): Promise<{
  readonly paths: readonly string[] | undefined;
  readonly unreadable: UnreadablePaths | undefined;
}> {
  const roots = request.paths ?? (request.path === undefined ? undefined : [request.path]);
  if (roots === undefined || cwd.includes("://"))
    return { paths: request.paths, unreadable: undefined };

  const local = await readableRoots(roots, (root) => path.resolve(cwd, root), cwd, "content");
  return {
    paths: request.paths === undefined ? undefined : local.roots,
    unreadable: local.unreadable,
  };
}

async function runAstGrep(
  pattern: string,
  request: SearchRequest,
  cwd: string,
  capture: SearchCaptureGuard,
  signal?: AbortSignal,
  environment?: SearchEnvironment,
  report?: (unread: PathReport) => void,
): Promise<AstGrepMatch[]> {
  signal?.throwIfAborted();
  const { rule, language } = astOptions(request) ?? {};
  // A rule runs through `scan` with one inline rule; JSON is valid YAML for ast-grep.
  const arguments_ =
    rule === undefined
      ? ["run", "--pattern", pattern, "--json=stream", "--no-ignore", "parent"]
      : [
          "scan",
          "--inline-rules",
          JSON.stringify({ id: "ast_search", language, severity: "hint", rule }),
          "--json=stream",
          "--no-ignore",
          "parent",
        ];

  for (const include of splitGlobList(request.include)) {
    arguments_.push("--globs", include);
  }

  for (const exclude of splitGlobList(request.exclude)) {
    arguments_.push("--globs", `!${exclude}`);
  }

  if (environment !== undefined) {
    return runOwnedAstGrep(environment, arguments_, request, cwd, capture, signal);
  }
  const scope = resolveSource(cwd, request.path ?? ".");
  // ast-grep matches globs with / against paths below the directory it runs in, so a search with
  // globs runs in the searched one. A file is passed as is: ast-grep applies no globs to it.
  const globbed = request.include !== undefined || request.exclude !== undefined;
  const runInScope =
    globbed &&
    (await stat(scope).then(
      (info) => info.isDirectory(),
      () => false,
    ));
  const executionCwd = runInScope ? scope : cwd;
  arguments_.push(runInScope ? "." : (request.path ?? "."));
  // Names each file ast-grep takes on stderr: it skips one it cannot read without a word.
  if (report !== undefined) arguments_.splice(1, 0, "--inspect", "entity");
  const result = await runLocalAstGrep(
    arguments_,
    executionCwd,
    capture,
    signal,
    undefined,
    report,
  );
  if (result.code !== 0 && result.code !== 1)
    throw new Error(result.stderr.trim() || `ast-grep exited with code ${String(result.code)}`);
  if (result.matches === undefined) throw new TypeError("ast-grep returned invalid JSON");
  return result.matches.map((match) => ({
    ...match,
    file: path.resolve(executionCwd, match.file),
  }));
}

/**
 * One match of ast-grep's `--json=stream` output, counted against the search's capture budget;
 * undefined when the line is not a match object. Throws `SearchCaptureLimitError` past the budget.
 */
function capturedMatch(line: string, capture: SearchCaptureGuard): AstGrepMatch | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const match = value as AstGrepMatch;
  if (typeof match.text !== "string" || typeof match.file !== "string") return undefined;
  capture.addMatch({
    source: match.file,
    matchedText: match.text,
    lineText: typeof match.lines === "string" ? match.lines : "",
  });
  // Each capture becomes a selection of its own, with its own copy of the text.
  for (const node of Object.values(match.metaVariables?.single ?? {}))
    capture.addText(node.text.length);
  for (const nodes of Object.values(match.metaVariables?.multi ?? {}))
    for (const node of nodes) capture.addText(node.text.length);
  return match;
}

/** Matches of whole `--json=stream` output; undefined when a line is not a match object. */
function capturedMatches(stdout: string, capture: SearchCaptureGuard): AstGrepMatch[] | undefined {
  capture.addOutput(Buffer.byteLength(stdout));
  const matches: AstGrepMatch[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    const match = capturedMatch(line, capture);
    if (match === undefined) return undefined;
    matches.push(match);
  }
  return matches;
}

/**
 * Runs the local ast-grep with `--json=stream` and parses each match as it arrives. The output
 * counts against `capture` while it streams: past the budget the process is stopped and the
 * call rejects with `SearchCaptureLimitError`, before the whole output is held in memory.
 * `matches` is undefined when the output is not a stream of match objects.
 */
function runLocalAstGrep(
  arguments_: readonly string[],
  cwd: string,
  capture: SearchCaptureGuard,
  signal: AbortSignal | undefined,
  input?: Buffer,
  report?: (unread: PathReport) => void,
): Promise<{ code: number | null; stderr: string; matches: AstGrepMatch[] | undefined }> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(localAstGrepCommand(), [...arguments_], {
      cwd,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    const matches: AstGrepMatch[] = [];
    let invalid = false;
    // Set when the capture budget runs out; the process is stopped and the call rejects with it.
    let limit: unknown;
    let stderr = "";
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const stop = (error: unknown): void => {
      limit ??= error;
      lines.close();
      // Closing the reader pauses the stream; drain what is left so the process can close.
      child.stdout.resume();
      child.kill("SIGTERM");
    };
    lines.on("line", (line) => {
      if (limit !== undefined || invalid || line.trim().length === 0) return;
      try {
        const match = capturedMatch(line, capture);
        if (match === undefined) invalid = true;
        else matches.push(match);
      } catch (error) {
        stop(error);
      }
    });
    // Bytes count as they arrive, so one huge line cannot grow past the budget unseen.
    child.stdout.on("data", (chunk: Buffer) => {
      if (limit !== undefined) return;
      try {
        capture.addOutput(chunk.length);
      } catch (error) {
        stop(error);
      }
    });
    const readLine = (line: string): void => {
      const inspected = inspectedFileLine.exec(line)?.[1];
      if (inspected !== undefined) {
        const file = path.resolve(cwd, inspected);
        try {
          accessSync(file, constants.R_OK);
        } catch (error) {
          report?.(pathReport(file, error));
        }
        return;
      }
      // The rest of `--inspect` output is no error of the run.
      if (line.startsWith("sg: ")) return;
      const [, source, error] = unreadablePathLine.exec(line) ?? [];
      if (source !== undefined && error !== undefined)
        report?.({ path: path.resolve(cwd, source), error });
      stderr += `${line}\n`;
    };
    createInterface({ input: child.stderr, crlfDelay: Infinity }).on(
      "line",
      wholeStderrLines(readLine),
    );
    const abort = (): void => {
      child.kill("SIGTERM");
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.once("error", (error) => {
      signal?.removeEventListener("abort", abort);
      reject(error);
    });
    if (input !== undefined) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    }
    child.once("close", (code) => {
      signal?.removeEventListener("abort", abort);
      lines.close();
      if (signal?.aborted === true) {
        reject(signal.reason instanceof Error ? signal.reason : new Error("AST search aborted"));
        return;
      }
      if (limit !== undefined) {
        reject(limit);
        return;
      }
      resolve({ code, stderr, matches: invalid ? undefined : matches });
    });
  });
}

function resolveSource(cwd: string, source: string, environment?: SearchEnvironment): string {
  if (environment !== undefined) return environment.resolve(cwd, source);
  if (source.includes("://") || cwd.includes("://"))
    throw new Error("No structural search owner for this resource.");
  return path.resolve(cwd, source);
}

async function runOwnedAstGrep(
  environment: SearchEnvironment,
  arguments_: string[],
  request: SearchRequest,
  cwd: string,
  capture: SearchCaptureGuard,
  signal?: AbortSignal,
): Promise<AstGrepMatch[]> {
  if (environment.execute === undefined)
    throw new Error("This resource owner does not support structural search execution.");
  const scope = environment.resolve(cwd, request.path ?? ".");
  const directory = await environment.isDirectory(scope, signal);
  const executionCwd = directory ? scope : environment.dirname(scope);
  arguments_.push(directory ? "." : `./${environment.basename(scope)}`);
  let result: { code: number; stdout: string };
  try {
    result = await environment.execute("ast-grep", arguments_, executionCwd, signal);
  } catch (error) {
    // The owner bounds command output below the capture budget; past it, the search is as
    // much too broad as past the budget itself.
    if ((error as { code?: unknown } | null)?.code === "CONTENT_LIMIT")
      throw new SearchCaptureLimitError(narrowedQuery);
    throw error;
  }
  signal?.throwIfAborted();
  if (result.code !== 0 && result.code !== 1)
    throw new Error(`Structural search failed with exit ${String(result.code)}.`);
  const matches = capturedMatches(result.stdout, capture);
  if (matches === undefined) throw new TypeError("ast-grep returned invalid JSON");
  return matches.map((match) => ({
    ...match,
    file: environment.resolve(executionCwd, match.file),
  }));
}

/** Searches of one pattern while other processes keep writing its files. */
const SOURCE_CHANGE_DELAYS_MS = [0, 100, 250, 500];

function sourceChanged(message: string): Error {
  return Object.assign(new Error(message), { code: "SOURCE_CHANGED" });
}

/**
 * Another Pi process may write a file between ast-grep's parse and this snapshot. Retries are
 * bounded; a file that keeps changing fails with what changed and how many runs it took.
 */
async function collectWhileSourceChanges<T>(
  collect: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await collect();
    } catch (error) {
      const delay = SOURCE_CHANGE_DELAYS_MS[attempt];
      const changed = (error as { code?: unknown } | null)?.code === "SOURCE_CHANGED";
      if (!changed || signal?.aborted) throw error;
      if (delay === undefined)
        throw sourceChanged(
          `${error instanceof Error ? error.message : String(error)} The structural search ran ${String(attempt + 1)} times and another process wrote its files during every run. Repeat it when those writes stop.`,
        );
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * Searches one local file through ast-grep's standard input, with the bytes read here, or the
 * text of its scope when it has one. Returns
 * undefined when the path is not one file or ast-grep cannot take the language from the request
 * or the file extension; the caller then lets ast-grep read the path.
 */
async function runAstGrepOnSnapshot(
  pattern: string,
  request: SearchRequest,
  cwd: string,
  capture: SearchCaptureGuard,
  signal: AbortSignal | undefined,
  scoped?: ResultSourceTarget,
): Promise<{ source: string; bytes: Buffer; matches: AstGrepMatch[] } | undefined> {
  // Globs filter files by path, which standard input does not have.
  if (
    request.path === undefined ||
    request.path.includes("://") ||
    cwd.includes("://") ||
    request.include !== undefined ||
    request.exclude !== undefined
  )
    return undefined;
  const source = path.resolve(cwd, request.path);
  const isFile =
    scoped !== undefined ||
    (await stat(source).then(
      (info) => info.isFile(),
      () => false,
    ));
  if (!isFile) return undefined;
  const { rule, language } = astOptions(request) ?? {};
  const lang = language ?? path.extname(source).slice(1);
  if (lang.length === 0) return undefined;
  // A scope holds the text its ranges describe; any other path is read now.
  const bytes =
    scoped === undefined ? await readFile(source, { signal }) : Buffer.from(scoped.expectedContent);
  const arguments_ =
    rule === undefined
      ? ["run", "--pattern", pattern, "--lang", lang, "--stdin", "--json=stream"]
      : [
          "scan",
          "--inline-rules",
          JSON.stringify({ id: "ast_search", language, severity: "hint", rule }),
          "--stdin",
          "--json=stream",
        ];
  // A failed run, such as for a language ast-grep does not know, lets the caller read the path.
  const result = await runLocalAstGrep(arguments_, cwd, capture, signal, bytes);
  if ((result.code !== 0 && result.code !== 1) || result.matches === undefined) return undefined;
  return { source, bytes, matches: result.matches.map((match) => ({ ...match, file: source })) };
}
