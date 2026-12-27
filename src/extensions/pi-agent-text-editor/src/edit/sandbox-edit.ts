/** One file as a script function receives it: no BOM and `\n` line endings. */
export interface OpenedText {
  readonly path: string;
  readonly text: string;
  readonly exists: boolean;
}

/** One file whose text the script function changed. */
export interface ChangedText {
  readonly path: string;
  readonly before: string;
  readonly after: string;
  readonly exists: boolean;
  /** The function took no text, so it replaces the file without having looked at it. */
  readonly blind: boolean;
}

/** What the `edit` tool answers to the function that runs in the Codemode sandbox. */
export type EditReply =
  | { readonly opened: readonly OpenedText[] }
  | { readonly saved: true }
  | { readonly failed: { readonly code: string; readonly message: string } };

export type EditRequest =
  | { readonly path: string; readonly open: readonly string[] }
  | { readonly path: string; readonly files: readonly ChangedText[] }
  /** Changes that a language server returned, as the script got them. */
  | { readonly path: string; readonly workspaceEdit: UncheckedWorkspaceEdit };

/** What a script passes as a `WorkspaceEdit`. The tool checks it before it changes a file. */
interface UncheckedWorkspaceEdit {
  readonly changes?: unknown;
  readonly documentChanges?: unknown;
}

type Replacement = string | ((...match: unknown[]) => string);
type ReplaceMethod = "replace" | "replaceAll";

export interface SandboxEdit {
  edit(
    target: string | readonly string[] | UncheckedWorkspaceEdit | null,
    change?: (text: string | readonly string[]) => unknown,
  ): Promise<boolean>;
  /** Wraps the first argument of a `replace` call, so `edit` learns what the call found. */
  observe(method: ReplaceMethod, pattern: unknown): unknown;
}

/**
 * Creates `edit` inside the Codemode sandbox. Its source text is injected into scripts, so it must
 * stay self-contained: it may not use anything declared outside its own body.
 */
export function createSandboxEdit(
  call: (request: EditRequest) => Promise<EditReply | null>,
  print: (note: string) => void,
): SandboxEdit {
  interface Observer {
    readonly path: string;
    readonly texts: Set<string>;
    readonly mistakes: string[];
    readonly missing: string[];
  }

  // Many agents may write one file, and an attempt takes only a few milliseconds.
  const maxAttempts = 10;
  const maxShownPlaces = 5;
  const maxShownText = 120;
  const observers = new Set<Observer>();
  const ownErrors = new WeakSet<Error>();

  /** An error of `edit` itself, unlike one that the script function throws. */
  const failure = (message: string, code?: string): Error => {
    const error = Object.assign(new Error(message), { code });
    ownErrors.add(error);
    return error;
  };
  const isStale = (error: unknown): boolean =>
    error instanceof Error && "code" in error && error.code === "STALE";

  const shorten = (text: string): string =>
    text.length > maxShownText ? `${text.slice(0, maxShownText)}…` : text;
  const quote = (pattern: string | RegExp): string =>
    typeof pattern === "string" ? shorten(JSON.stringify(pattern)) : shorten(String(pattern));

  const placesOf = (text: string, pattern: string): number[] => {
    if (pattern === "") return [0];
    const places: number[] = [];
    for (let at = text.indexOf(pattern); at >= 0; at = text.indexOf(pattern, at + pattern.length))
      places.push(at);
    return places;
  };

  const showPlace = (text: string, at: number): string => {
    const line = text.slice(0, at).split("\n").length;
    return `  ${line}: ${shorten((text.split("\n")[line - 1] ?? "").trim())}`;
  };

  /** The text as a person sees it: look-alike spaces, quotes and dashes become the plain ones. */
  const plain = (text: string): string =>
    text
      .replaceAll(/[\u200B-\u200D\u2060\uFEFF]/gu, "")
      .replaceAll(/[\u2018\u2019\u201A\u201B]/gu, "'")
      .replaceAll(/[\u201C\u201D\u201E\u201F]/gu, '"')
      .replaceAll(/[\u2010-\u2015\u2212]/gu, "-")
      .replaceAll(/\s+/gu, " ")
      .trim();

  /** Shows the invisible or look-alike characters of a line, which a plain quote would hide. */
  const reveal = (line: string): string =>
    JSON.stringify(shorten(line)).replaceAll(
      /[\u00A0\u2000-\u200F\u2010-\u201F\u2028-\u202F\u205F\u2060\u2212\u3000\uFEFF]/gu,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );

  const similarLine = (text: string, pattern: string): string | undefined => {
    const wanted = pattern
      .split("\n")
      .map(plain)
      .reduce((longest, line) => (line.length > longest.length ? line : longest), "");
    if (wanted === "") return undefined;
    const words = new Set(wanted.split(/\W+/u).filter(Boolean));
    let best: { line: string; number: number; score: number } | undefined;
    for (const [index, line] of text.split("\n").entries()) {
      const candidate = plain(line);
      const shared = new Set(candidate.split(/\W+/u).filter((word) => words.has(word))).size;
      const score = candidate.includes(wanted) ? 1 : shared / Math.max(words.size, 1);
      if (score > (best?.score ?? 0.5)) best = { line, number: index + 1, score };
    }
    return best && `Similar text in line ${best.number}: ${reveal(best.line)}`;
  };

  const inspect = (
    observer: Observer,
    method: ReplaceMethod,
    text: string,
    pattern: string | RegExp,
    replacement: Replacement,
  ): void => {
    if (typeof pattern !== "string") {
      if (text.search(pattern) < 0) observer.missing.push(`${quote(pattern)} was not found.`);
      return;
    }
    const places = placesOf(text, pattern);
    if (places.length === 0) {
      const similar = similarLine(text, pattern);
      observer.missing.push(`${quote(pattern)} was not found.${similar ? ` ${similar}` : ""}`);
      return;
    }
    if (method === "replace" && places.length > 1) {
      const shown = places.slice(0, maxShownPlaces).map((at) => showPlace(text, at));
      if (places.length > shown.length) shown.push(`  … ${places.length - shown.length} more`);
      observer.mistakes.push(
        `${quote(pattern)} occurs ${places.length} times. Add text around it to select one place, or use replaceAll for all of them:\n${shown.join("\n")}`,
      );
    }
    const special =
      typeof replacement === "string" ? /\$[$&`']/u.exec(replacement)?.[0] : undefined;
    if (special !== undefined)
      observer.mistakes.push(
        `JavaScript does not insert ${JSON.stringify(special)} in a replacement string as is. To insert it as is, pass a function: ${method}(${quote(pattern)}, () => newText).`,
      );
  };

  const observe = (method: ReplaceMethod, pattern: unknown): unknown => {
    if (observers.size === 0) return pattern;
    if (typeof pattern !== "string" && !(pattern instanceof RegExp)) return pattern;
    return {
      [Symbol.replace](text: string, replacement: Replacement): string {
        const result = text[method](pattern, replacement as string);
        for (const observer of observers) {
          // Only replacements in the text of the file count, not those in smaller strings.
          if (!observer.texts.has(text)) continue;
          inspect(observer, method, text, pattern, replacement);
          observer.texts.add(result);
        }
        return result;
      },
    };
  };

  const send = async (request: EditRequest): Promise<Exclude<EditReply, { failed: unknown }>> => {
    const reply = await call(request);
    if (reply === null) throw failure(`edit ${request.path} failed. The file may have changed.`);
    if ("failed" in reply) throw failure(reply.failed.message, reply.failed.code);
    return reply;
  };

  const changeOnce = async (
    paths: readonly string[],
    single: boolean,
    change: (text: string | readonly string[]) => unknown,
  ): Promise<boolean> => {
    const label = paths.join(", ");
    const reply = await send({ path: label, open: paths });
    if (!("opened" in reply)) throw failure(`edit ${label} could not open the file.`);
    const files = reply.opened;

    const own = files.map(({ path, text }): Observer => ({
      path,
      texts: new Set([text]),
      mistakes: [],
      missing: [],
    }));
    for (const observer of own) observers.add(observer);
    let returned: unknown;
    try {
      const texts = files.map(({ text }) => text);
      returned = await change(single ? (texts[0] ?? "") : texts);
    } finally {
      for (const observer of own) observers.delete(observer);
    }

    const results: readonly unknown[] = single
      ? [returned]
      : Array.isArray(returned)
        ? returned
        : [];
    if (results.length !== files.length)
      throw failure(
        `edit ${label}: the function must return an array with the new text of each of the ${files.length} files. Nothing was written.`,
      );
    for (const [index, { path }] of files.entries()) {
      const result = results[index];
      if (typeof result !== "string")
        throw failure(
          `edit ${path}: the function returned ${result === null ? "null" : typeof result}, not the new text. Nothing was written.`,
        );
    }
    const mistakes = own.flatMap(({ path, mistakes }) =>
      mistakes.map((mistake) => `${path}: ${mistake}`),
    );
    if (mistakes.length > 0)
      throw failure(`edit wrote nothing.\n${[...new Set(mistakes)].join("\n")}`);

    const changed: ChangedText[] = [];
    for (const [index, file] of files.entries()) {
      const after = results[index] as string;
      if (after !== file.text || !file.exists)
        changed.push({
          path: file.path,
          before: file.text,
          after,
          exists: file.exists,
          blind: change.length === 0,
        });
    }
    if (changed.length > 0) await send({ path: label, files: changed });

    for (const [index, { path, missing }] of own.entries()) {
      const unchanged = files[index]?.exists && results[index] === files[index].text;
      if (unchanged) print(`edit ${path}: nothing changed. ${missing.join(" ")}`.trim());
      else if (missing.length > 0) print(`edit ${path}: saved, but ${missing.join(" ")}`);
    }
    return changed.length > 0;
  };

  /** Applies what `lsp` returned. Unlike a function, it cannot run again on a changed file. */
  const applyWorkspaceEdit = async (
    workspaceEdit: UncheckedWorkspaceEdit | null | undefined,
  ): Promise<boolean> => {
    if (workspaceEdit === null || workspaceEdit === undefined)
      throw failure("edit received no changes. Nothing was written.");
    const documents = workspaceEdit.documentChanges ?? workspaceEdit.changes;
    if (typeof documents !== "object" || documents === null)
      throw failure(
        "Call edit(path, text => newText), or edit(change) with a WorkspaceEdit of the language server. Nothing was written.",
      );
    if (Object.keys(documents).length === 0) return false;
    await send({ path: "workspace edit", workspaceEdit });
    return true;
  };

  return {
    observe,
    async edit(target, change) {
      // The frame of `edit` itself comes first. The script needs the line that called it.
      const frames = (new Error("").stack ?? "")
        .split("\n")
        .filter((line) => /^\s*at /u.test(line));
      const caller = frames.slice(1).join("\n");
      const single = typeof target === "string";
      const paths = single
        ? [target]
        : Array.isArray(target)
          ? (target as readonly string[])
          : undefined;
      if (paths !== undefined && typeof change !== "function")
        throw new TypeError("Call edit(path, text => newText): a path and a function.");
      for (let attempt = 1; ; attempt += 1) {
        try {
          if (paths === undefined || change === undefined)
            return await applyWorkspaceEdit(target as UncheckedWorkspaceEdit | null | undefined);
          return await changeOnce(paths, single, change);
        } catch (error) {
          // Someone else wrote the file after it was opened: run the function on the new text.
          if (isStale(error) && paths !== undefined && attempt < maxAttempts) continue;
          // As in every QuickJS stack, the message is not a part of it.
          if (error instanceof Error && ownErrors.has(error)) error.stack = caller;
          throw error;
        }
      }
    },
  };
}
