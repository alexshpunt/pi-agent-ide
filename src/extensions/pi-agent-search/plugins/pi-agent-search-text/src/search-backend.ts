import { spawn } from "node:child_process";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { splitGlobList, type SearchEnvironment } from "pi-agent-search/api/search";
import { createInterface } from "node:readline";
import { trackToolCleanup } from "pi-agent-resource";

import {
  mergeUnreadablePaths,
  parentIgnoreArguments,
  resolveRipgrepExecutable,
  RipgrepStderr,
  type UnreadablePaths,
} from "#src/ripgrep.ts";

import { type SearchCondition, satisfiesSearchCondition } from "#src/search-query.ts";
import { readableRoots } from "#src/unreadable-paths.ts";
import type { TextSearchMatch } from "#src/search-session.ts";
import { SearchCaptureGuard, SearchCaptureLimitError } from "pi-agent-search/api/search";

export interface TextSearchRequest {
  readonly query: string;
  readonly path?: string;
  /** Several files and directories, each searched like `path`; see {@link searchEachPath}. */
  readonly paths?: readonly string[];
  readonly include?: string;
  readonly exclude?: string;
  readonly regex?: boolean;
  /** Line conditions checked separately from the match pattern, without generated lookaround. */
  readonly condition?: SearchCondition;
  readonly caseSensitive?: boolean;
  readonly wholeWord?: boolean;
  /** Let one match span line breaks (`--multiline --multiline-dotall`). */
  readonly multiline?: boolean;
  readonly limit?: number;
}

/** Reject inputs that line-based matching cannot honor instead of silently changing them. */
function assertSupportedPattern(request: TextSearchRequest): void {
  if (request.multiline === true) {
    if (request.condition !== undefined)
      throw new Error(
        "Boolean conditions check single lines and cannot be combined with multiline. Use one regex with multiline instead.",
      );
    return;
  }
  if (/\r|\n/u.test(request.query))
    throw new Error("A pattern with line breaks requires multiline: true.");
}

/**
 * Ripgrep's BOM sniffing drops a UTF-8 BOM: line 1's text and offsets start after it. The editor
 * keeps the BOM as line 1's first character, so line-1 matches of such a text get it back here.
 * Other encodings stay transcoded, so UTF-16 files are still found.
 */
function withUtf8Bom(match: TextSearchMatch): TextSearchMatch {
  if (match.lineNumber !== 1) return match;
  return {
    ...match,
    lineText: `\uFEFF${match.lineText}`,
    startColumn: match.startColumn + 1,
    endColumn: (match.endLineNumber ?? 1) === 1 ? match.endColumn + 1 : match.endColumn,
  };
}

/** Restores the BOM of every matched file that starts with one; only files with a line-1 match are read. */
async function withUtf8Boms(
  result: TextSearchBackendResult,
  signal?: AbortSignal,
  environment?: SearchEnvironment,
): Promise<TextSearchBackendResult> {
  const sources = new Set(
    result.matches.filter((match) => match.lineNumber === 1).map((match) => match.source),
  );
  if (sources.size === 0) return result;
  const withBom = new Set<string>();
  await Promise.all(
    [...sources].map(async (source) => {
      if (await startsWithUtf8Bom(source, signal, environment)) withBom.add(source);
    }),
  );
  if (withBom.size === 0) return result;
  return {
    ...result,
    matches: result.matches.map((match) =>
      withBom.has(match.source) ? withUtf8Bom(match) : match,
    ),
  };
}

async function startsWithUtf8Bom(
  source: string,
  signal?: AbortSignal,
  environment?: SearchEnvironment,
): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    // The owner has no ranged read; its text keeps a BOM as its first character.
    if (environment !== undefined)
      return (await environment.readText(source, signal)).startsWith("\uFEFF");
    const file = await open(source, "r");
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(3), 0, 3, 0);
      return bytesRead === 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
    } finally {
      await file.close();
    }
  } catch {
    signal?.throwIfAborted();
    // An unreadable file cannot register its matches anyway; its registration reports why.
    return false;
  }
}

function multilineArguments(request: TextSearchRequest): string[] {
  return request.multiline === true ? ["--multiline", "--multiline-dotall"] : [];
}

export interface TextSearchBackendResult {
  readonly matches: readonly TextSearchMatch[];
  readonly complete: boolean;
  /** Paths ripgrep skipped because it could not read them; matches in them are missing. */
  readonly unreadable?: UnreadablePaths;
}

interface RipgrepMatchEvent {
  readonly type: "match";
  readonly data: {
    readonly path: { readonly text?: string };
    readonly lines: { readonly text?: string };
    readonly line_number: number;
    readonly submatches: readonly {
      readonly start: number;
      readonly end: number;
    }[];
  };
}

/** Register a lazy snapshot of confirmed matches; term probes cannot report matches of a Boolean query. */
export type ObserveSearchMatches = (snapshot: () => readonly TextSearchMatch[]) => void;

export async function searchText(
  request: TextSearchRequest,
  cwd: string,
  signal?: AbortSignal,
  budget?: SearchCaptureBudget,
  environment?: SearchEnvironment,
  observe?: ObserveSearchMatches,
): Promise<TextSearchBackendResult> {
  if (request.query.length === 0) {
    throw new Error("Search query must not be empty.");
  }

  assertSupportedPattern(request);

  if (request.paths !== undefined) {
    const { roots, unreadable } = await readableTextRoots(request.paths, cwd, environment);
    const result = await searchEachPath(
      roots,
      budget,
      (root, rootBudget, observeRoot) =>
        searchText(
          { ...request, paths: undefined, path: root },
          cwd,
          signal,
          rootBudget,
          environment,
          observeRoot,
        ),
      observe,
    );
    const merged = mergeUnreadablePaths(unreadable, result.unreadable);
    return { ...result, ...(merged === undefined ? {} : { unreadable: merged }) };
  }
  // One path that cannot be read fails the search.
  if (request.path !== undefined) await readableTextRoots([request.path], cwd, environment);

  if (request.condition !== undefined)
    return searchBoolean(
      request,
      (pattern, onLine) => searchPattern(pattern, cwd, signal, onLine, undefined, environment),
      signal,
    );
  return searchPattern(request, cwd, signal, undefined, budget, environment, observe);
}

/** The requested paths a text search can read. Only local ones are checked: an owner reads its own. */
export async function readableTextRoots(
  roots: readonly string[],
  cwd: string,
  environment?: SearchEnvironment,
) {
  if (environment !== undefined || cwd.includes("://")) return { roots, unreadable: undefined };
  return readableRoots(roots, (root) => path.resolve(cwd, stripFilePrefix(root)), cwd, "content");
}

/**
 * Search each listed path as a search of that path alone, so ignore files and globs apply to it as
 * they would on their own. A file found under an earlier path is not counted again.
 */
export async function searchEachPath(
  paths: readonly string[],
  budget: SearchCaptureBudget | undefined,
  search: (
    root: string,
    budget: SearchCaptureBudget | undefined,
    observe?: ObserveSearchMatches,
  ) => Promise<TextSearchBackendResult>,
  observe?: ObserveSearchMatches,
): Promise<TextSearchBackendResult> {
  const matches: TextSearchMatch[] = [];
  const searched = new Set<string>();
  const capture = new SearchCaptureGuard();
  let complete = true;
  let unreadable: UnreadablePaths | undefined;
  for (const root of paths) {
    const remaining = budget && { ...budget, matches: budget.matches - matches.length };
    if (remaining !== undefined && remaining.matches <= 0) {
      complete = false;
      break;
    }
    const result = await search(
      root,
      remaining,
      observe &&
        ((snapshot) => {
          observe(() => [...matches, ...snapshot().filter((match) => !searched.has(match.source))]);
        }),
    );
    const found = new Set<string>();
    for (const match of result.matches) {
      if (searched.has(match.source)) continue;
      found.add(match.source);
      capture.addMatch(match);
      matches.push(match);
    }
    for (const source of found) searched.add(source);
    observe?.(() => matches);
    complete &&= result.complete;
    unreadable = mergeUnreadablePaths(unreadable, result.unreadable);
  }
  matches.sort(compareMatches);
  return { matches, complete, ...(unreadable === undefined ? {} : { unreadable }) };
}

/** Reuse ordinary text-search scope, ignores, and glob parsing for the extra scan. */
export async function ripgrepScope(
  request: TextSearchRequest,
  cwd: string,
  environment?: SearchEnvironment,
  signal?: AbortSignal,
) {
  if (request.paths !== undefined) throw new Error("Search each listed path on its own.");
  if (environment === undefined && (request.path?.includes("://") || cwd.includes("://")))
    throw new Error("No search environment owns this scope.");
  const target =
    environment?.resolve(cwd, stripFilePrefix(request.path ?? ".")) ??
    path.resolve(cwd, stripFilePrefix(request.path ?? "."));
  const directory =
    environment === undefined
      ? (await stat(target)).isDirectory()
      : await environment.isDirectory(target, signal);
  return {
    cwd: directory ? target : (environment?.dirname(target) ?? path.dirname(target)),
    target: directory ? "." : `./${environment?.basename(target) ?? path.basename(target)}`,
    arguments: [
      "--no-config",
      // Ripgrep searches a file scope even when an ignore file names it.
      ...(directory
        ? await parentIgnoreArguments(target, environment, signal)
        : ["--no-ignore-parent"]),
      "--color=never",
      ...splitGlobList(request.include).flatMap((glob) => ["--glob", glob]),
      ...splitGlobList(request.exclude).flatMap((glob) => ["--glob", `!${glob}`]),
    ],
  };
}
/** Candidate verification may stop with incomplete coverage below the hard safety bounds. */
export interface SearchCaptureBudget {
  readonly matches: number;
  readonly bytes: number;
}
type MatchingLine = (source: string, lineNumber: number) => void;

/** Search exactly the supplied source text with the same ripgrep engine as file searches. */
export async function searchTextContent(
  request: TextSearchRequest,
  content: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<TextSearchBackendResult> {
  assertSupportedPattern(request);
  if (request.condition !== undefined)
    return searchBoolean(
      request,
      async (pattern, onLine) => {
        const result = await searchTextContent(pattern, content, cwd, signal);
        for (const match of result.matches) onLine?.(match.source, match.lineNumber);
        return result;
      },
      signal,
    );
  const search = (engine: string[]) =>
    runRipgrep(
      [
        "--json",
        "--no-config",
        "--color=never",
        "--with-filename",
        "--line-number",
        ...engine,
        request.caseSensitive === true ? "--case-sensitive" : "--ignore-case",
        ...(request.wholeWord === true ? ["--word-regexp"] : []),
        ...multilineArguments(request),
        "--",
        request.query,
        "-",
      ],
      cwd,
      signal,
      undefined,
      undefined,
      // An empty source still has one position. Ripgrep excludes the record delimiter from matches.
      content.length === 0 ? "\n" : content,
    );
  const found =
    request.regex === true
      ? await withRegexEngineFallback(search, signal)
      : await search(["--fixed-strings"]);
  // The text is at hand: a BOM is its first character.
  const result = content.startsWith("\uFEFF")
    ? { ...found, matches: found.matches.map(withUtf8Bom) }
    : found;
  return content.length === 0
    ? {
        ...result,
        matches: result.matches.filter(
          (match) => match.lineNumber === 1 && match.startColumn === 0 && match.endColumn === 0,
        ),
      }
    : result;
}

async function searchPattern(
  request: TextSearchRequest,
  cwd: string,
  signal?: AbortSignal,
  onLine?: MatchingLine,
  budget?: SearchCaptureBudget,
  environment?: SearchEnvironment,
  observe?: ObserveSearchMatches,
): Promise<TextSearchBackendResult> {
  const scope = await ripgrepScope(request, cwd, environment, signal);
  const searchCwd = scope.cwd;
  signal?.throwIfAborted();
  const commonArguments = [
    "--json",
    "--line-buffered",
    "--with-filename",
    "--line-number",
    request.caseSensitive === true ? "--case-sensitive" : "--ignore-case",
    ...(request.wholeWord === true ? ["--word-regexp"] : []),
    ...multilineArguments(request),
    ...scope.arguments,
    "--",
    request.query,
    scope.target,
  ];

  const found =
    request.regex !== true
      ? await runRipgrep(
          ["--fixed-strings", ...commonArguments],
          searchCwd,
          signal,
          onLine,
          budget,
          undefined,
          environment,
          observe,
        )
      : await withRegexEngineFallback(
          (engine) =>
            runRipgrep(
              [...engine, ...commonArguments],
              searchCwd,
              signal,
              onLine,
              budget,
              undefined,
              environment,
              observe,
            ),
          signal,
        );
  // Line collection for Boolean conditions reports line numbers only, which a BOM does not move.
  return onLine === undefined ? withUtf8Boms(found, signal, environment) : found;
}

/**
 * Run a regex search with ripgrep's automatic engine and, when its PCRE2 engine gives up on the
 * regex, once more with the default engine. A second failure is reported with the first.
 */
async function withRegexEngineFallback(
  search: (engine: string[]) => Promise<TextSearchBackendResult>,
  signal?: AbortSignal,
): Promise<TextSearchBackendResult> {
  try {
    return await search(["--engine", "auto"]);
  } catch (error) {
    if (!isPcre2MatchLimitError(error)) {
      if (
        error instanceof Error &&
        /PCRE2 is not available|does not support PCRE2/iu.test(error.message)
      ) {
        throw new Error(
          "This regex requires PCRE2. Install ripgrep with PCRE2 support or simplify the regex.",
          { cause: error },
        );
      }
      throw error;
    }
    try {
      return await search(["--engine", "default"]);
    } catch (fallbackError) {
      if (signal?.aborted) throw fallbackError;
      throw new AggregateError(
        [error, fallbackError],
        "Regex exceeded the PCRE2 match limit and cannot run with the default engine. Narrow the search or simplify the regex.",
        { cause: fallbackError },
      );
    }
  }
}

async function searchBoolean(
  request: TextSearchRequest,
  search: (pattern: TextSearchRequest, onLine?: MatchingLine) => Promise<TextSearchBackendResult>,
  signal?: AbortSignal,
): Promise<TextSearchBackendResult> {
  const condition = request.condition;
  if (condition === undefined) throw new Error("Boolean search requires a line condition.");
  const patterns = new Set<string>();
  function collect(node: SearchCondition): void {
    if (node.kind === "term") {
      patterns.add(node.value);
      return;
    }
    collect(node.left);
    collect(node.right);
  }
  collect(condition);
  const { condition: _condition, ...scope } = request;
  const present = new Map<string, Set<string>>();
  const lineKey = (match: TextSearchMatch): string =>
    JSON.stringify([match.source, match.lineNumber]);
  for (const pattern of patterns) {
    signal?.throwIfAborted();
    const lines = new Set<string>();
    await search(
      { ...scope, query: pattern, regex: true, wholeWord: false },
      (source, lineNumber) => lines.add(JSON.stringify([source, lineNumber])),
    );
    present.set(pattern, lines);
  }
  const result = await search(scope);
  const selected = new Set<string>();
  const matches = result.matches.filter((match) => {
    const key = lineKey(match);
    if (
      selected.has(key) ||
      !satisfiesSearchCondition(condition, (pattern) => present.get(pattern)?.has(key) === true)
    )
      return false;
    selected.add(key);
    return true;
  });
  return { ...result, matches };
}
function runRipgrep(
  arguments_: readonly string[],
  cwd: string,
  signal?: AbortSignal,
  onLine?: MatchingLine,
  budget?: SearchCaptureBudget,
  input?: string,
  environment?: SearchEnvironment,
  observe?: ObserveSearchMatches,
): Promise<TextSearchBackendResult> {
  signal?.throwIfAborted();
  if (environment !== undefined)
    return runOwnedRipgrep(arguments_, cwd, environment, signal, onLine, budget, observe);
  return new Promise((resolve, reject) => {
    const child = spawn(resolveRipgrepExecutable(), arguments_, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd,
    });
    let bytes = 0;
    let limited = false;
    const capture = new SearchCaptureGuard();
    let captureError: SearchCaptureLimitError | undefined;
    child.stdout.on("data", (chunk: Buffer) => {
      if (limited || captureError !== undefined) return;
      bytes += chunk.length;
      if (budget !== undefined && bytes > budget.bytes) {
        limited = true;
        child.kill();
        return;
      }
      try {
        capture.addOutput(chunk.length);
      } catch (error) {
        captureError = error as SearchCaptureLimitError;
        output.close();
        child.kill();
      }
    });
    const output = createInterface({ input: child.stdout });
    child.stdin.on("error", () => {
      /* The process close/error event reports failed searches. */
    });
    child.stdin.end(input);
    const matches: TextSearchMatch[] = [];
    observe?.(() => matches);
    const stderr = new RipgrepStderr((printed) => path.resolve(cwd, printed));
    let parseError: unknown;

    const closed = new Promise<void>((done) => child.once("close", () => done()));
    const abort = (): void => {
      trackToolCleanup(closed);
      child.kill("SIGKILL");
    };
    const cleanup = (): void => {
      signal?.removeEventListener("abort", abort);
      output.close();
    };

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr.write(chunk);
    });
    output.on("line", (line) => {
      if (
        signal?.aborted ||
        limited ||
        captureError !== undefined ||
        parseError !== undefined ||
        line.length === 0
      ) {
        return;
      }

      try {
        const event = JSON.parse(line) as { readonly type?: unknown };

        if (event.type !== "match") {
          return;
        }

        if (onLine !== undefined) {
          const { path: source, line_number: lineNumber } = (event as RipgrepMatchEvent).data;
          if (source.text !== undefined && Number.isSafeInteger(lineNumber)) {
            const resolved = path.resolve(cwd, source.text);
            capture.addLine(resolved);
            onLine(resolved, lineNumber);
          }
          return;
        }
        for (const match of matchesFromEvent(event as RipgrepMatchEvent, cwd)) {
          if (budget !== undefined && matches.length === budget.matches) {
            limited = true;
            child.kill();
            break;
          }
          capture.addMatch(match);
          matches.push(match);
        }
      } catch (error) {
        if (error instanceof SearchCaptureLimitError) captureError = error;
        else parseError = error;
        child.kill();
      }
    });
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code) => {
      cleanup();

      if (signal?.aborted === true) {
        const error = new Error("Search was aborted.");
        error.name = "AbortError";
        reject(error);
        return;
      }

      if (captureError !== undefined) {
        reject(captureError);
        return;
      }
      if (parseError !== undefined) {
        reject(new Error("Unable to parse ripgrep search output.", { cause: parseError }));
        return;
      }

      if (!limited && stderr.failed(code)) {
        reject(new Error(stderr.message || `ripgrep exited with code ${String(code)}.`));
        return;
      }

      matches.sort(compareMatches);
      const unreadable = limited ? undefined : stderr.unreadable(code);
      resolve({ matches, complete: !limited, ...(unreadable === undefined ? {} : { unreadable }) });
    });

    signal?.addEventListener("abort", abort, { once: true });

    if (signal?.aborted === true) {
      abort();
    }
  });
}

async function runOwnedRipgrep(
  arguments_: readonly string[],
  cwd: string,
  environment: SearchEnvironment,
  signal?: AbortSignal,
  onLine?: MatchingLine,
  budget?: SearchCaptureBudget,
  observe?: ObserveSearchMatches,
): Promise<TextSearchBackendResult> {
  const matches: TextSearchMatch[] = [];
  observe?.(() => matches);
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  let bytes = 0;
  const state = { limited: false };
  const capture = new SearchCaptureGuard();
  let captureError: Error | undefined;
  let unreadable: UnreadablePaths | undefined;
  try {
    const result = await environment.runLines(
      arguments_,
      cwd,
      (line) => {
        if (controller.signal.aborted || captureError !== undefined || !line.length) return;
        try {
          bytes += Buffer.byteLength(line) + 1;
          if (budget !== undefined && bytes > budget.bytes) {
            state.limited = true;
            controller.abort();
            return;
          }
          capture.addOutput(Buffer.byteLength(line) + 1);
          const event = JSON.parse(line) as
            | RipgrepMatchEvent
            | { type: "begin" | "end" | "summary"; data: never };
          if (event.type !== "match") return;
          if (onLine !== undefined) {
            const source = event.data.path.text;
            if (source !== undefined && Number.isSafeInteger(event.data.line_number)) {
              const resolved = environment.resolve(cwd, source);
              capture.addLine(resolved);
              onLine(resolved, event.data.line_number);
            }
            return;
          }
          for (const match of matchesFromEvent(event, cwd, environment)) {
            if (budget !== undefined && matches.length >= budget.matches) {
              state.limited = true;
              controller.abort();
              break;
            }
            capture.addMatch(match);
            matches.push(match);
          }
        } catch (error) {
          captureError =
            error instanceof Error
              ? error
              : new Error("Unable to process ripgrep search output.", { cause: error });
          controller.abort(captureError);
          throw error;
        }
      },
      controller.signal,
    );
    if (captureError !== undefined) throw captureError;
    const stderr = new RipgrepStderr((printed) => environment.resolve(cwd, printed));
    stderr.write(result.stderr);
    if (stderr.failed(result.code)) throw new Error(stderr.message || "Ripgrep failed.");
    unreadable = stderr.unreadable(result.code);
  } catch (error) {
    signal?.throwIfAborted();
    if (captureError !== undefined) throw captureError;
    if (!state.limited) throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  signal?.throwIfAborted();
  matches.sort(compareMatches);
  return {
    matches,
    complete: !state.limited,
    ...(unreadable === undefined || state.limited ? {} : { unreadable }),
  };
}

function isPcre2MatchLimitError(error: unknown): boolean {
  return (
    error instanceof Error && /PCRE2: error matching: match limit exceeded/iu.test(error.message)
  );
}

function* matchesFromEvent(
  event: RipgrepMatchEvent,
  cwd: string,
  environment?: SearchEnvironment,
): Generator<TextSearchMatch> {
  const source = event.data.path.text;
  const rawLine = event.data.lines.text;

  if (
    source === undefined ||
    rawLine === undefined ||
    !Number.isSafeInteger(event.data.line_number)
  ) {
    return;
  }

  // Multiline mode reports every line a match touches in one event; offsets count from its start.
  // Only LF ends a line, as in the editor: a CRLF line's text keeps its CR.
  const lines = rawLine.split("\n");
  const lineBuffer = Buffer.from(rawLine);
  const position = (byteOffset: number) => {
    const prefix = lineBuffer.subarray(0, byteOffset).toString("utf8");
    const lineIndex = prefix.split("\n").length - 1;
    return { lineIndex, column: prefix.length - prefix.lastIndexOf("\n") - 1 };
  };
  for (const submatch of event.data.submatches) {
    if (submatch.start < 0 || submatch.end < submatch.start || submatch.end > lineBuffer.length) {
      continue;
    }

    const start = position(submatch.start);
    const end = position(submatch.end);
    yield {
      source: environment?.resolve(cwd, source) ?? path.resolve(cwd, source),
      lineNumber: event.data.line_number + start.lineIndex,
      startColumn: start.column,
      ...(end.lineIndex === start.lineIndex
        ? {}
        : { endLineNumber: event.data.line_number + end.lineIndex }),
      endColumn: end.column,
      matchedText:
        end.lineIndex === start.lineIndex
          ? (lines[start.lineIndex] ?? "").slice(start.column, end.column)
          : lineBuffer.subarray(submatch.start, submatch.end).toString("utf8"),
      lineText: lines[start.lineIndex] ?? "",
    };
  }
}

function stripFilePrefix(source: string): string {
  return source.startsWith("@") ? source.slice(1) : source;
}

function compareMatches(left: TextSearchMatch, right: TextSearchMatch): number {
  return (
    left.source.localeCompare(right.source) ||
    left.lineNumber - right.lineNumber ||
    left.startColumn - right.startColumn ||
    left.endColumn - right.endColumn
  );
}
