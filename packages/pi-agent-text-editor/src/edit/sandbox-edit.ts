import type { edit, write } from "#src/api/edit.declaration.ts";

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
  /** `address` is what a write to an address such as `task://new` created. */
  | { readonly saved: true; readonly address?: string }
  /** `stale`: the file changed after it was opened, so a new attempt can help. */
  | { readonly failed: string; readonly stale?: boolean };

export type EditRequest =
  | { readonly path: string; readonly open: readonly string[] }
  /** The complete text for an address that saves it itself. The answer for a file is its present text. */
  | { readonly path: string; readonly write: string }
  | { readonly path: string; readonly files: readonly ChangedText[] }
  /** Files whose text the function returned as it was. The agent gets a line for each one. */
  | { readonly path: string; readonly unchanged: readonly string[] }
  /** Changes that a language server returned, as the script got them. */
  | { readonly path: string; readonly workspaceEdit: UncheckedWorkspaceEdit };

/** What a script passes as a `WorkspaceEdit`. The tool checks it before it changes a file. */
interface UncheckedWorkspaceEdit {
  readonly changes?: unknown;
  readonly documentChanges?: unknown;
}

/** The function of a script. It gets one text or a list, as the call named one path or a list. */
type TextChange = (text: string | readonly string[]) => unknown;

/** The functions that the model reads about, and the forms that only other code sends. */
export interface SandboxEdit {
  readonly edit: typeof edit &
    ((change: UncheckedWorkspaceEdit | null | undefined) => Promise<boolean>);
  readonly write: typeof write &
    ((file: { readonly path: string; readonly content: string }) => Promise<boolean | string>);
}

/**
 * Creates `edit` and `write` inside the Codemode sandbox. Its source text is injected into scripts, so it must
 * stay self-contained: it may not use anything declared outside its own body.
 */
export function createSandboxEdit(
  call: (request: EditRequest) => Promise<EditReply | null>,
): SandboxEdit {
  // Many agents may write one file, and an attempt takes only a few milliseconds.
  const maxAttempts = 10;
  const ownErrors = new WeakSet<Error>();
  const staleErrors = new WeakSet<Error>();

  /** An error of `edit` itself, unlike one that the script function throws. */
  const failure = (message: string): Error => {
    const error = new Error(message);
    ownErrors.add(error);
    return error;
  };

  const send = async (request: EditRequest): Promise<Exclude<EditReply, { failed: unknown }>> => {
    const reply = await call(request);
    if (reply === null) throw failure(`edit ${request.path} failed. The file may have changed.`);
    if (!("failed" in reply)) return reply;
    const error = failure(reply.failed);
    if (reply.stale === true) staleErrors.add(error);
    throw error;
  };

  const open = async (paths: readonly string[], label: string): Promise<readonly OpenedText[]> => {
    const reply = await send({ path: label, open: paths });
    if (!("opened" in reply)) throw failure(`edit ${label} could not open the file.`);
    return reply.opened;
  };

  const save = async (label: string, files: readonly ChangedText[]): Promise<boolean> => {
    const isChanged = ({ exists, before, after }: ChangedText) => !exists || after !== before;
    const changed = files.filter(isChanged);
    const unchanged = files.filter((file) => !isChanged(file)).map(({ path }) => path);
    if (changed.length > 0) await send({ path: label, files: changed });
    if (unchanged.length > 0) await send({ path: label, unchanged });
    return changed.length > 0;
  };

  const changeOnce = async (
    paths: readonly string[],
    single: boolean,
    change: TextChange,
  ): Promise<boolean> => {
    const label = paths.join(", ");
    const files = await open(paths, label);
    const missing = files.find(({ exists }) => !exists);
    if (missing !== undefined)
      throw failure(`${missing.path} does not exist. write(path, text) creates a file.`);

    const texts = files.map(({ text }) => text);
    const returned = await change(single ? (texts[0] ?? "") : texts);
    const results: readonly unknown[] = single
      ? [returned]
      : Array.isArray(returned)
        ? returned
        : [];
    if (results.length !== files.length)
      throw failure(
        `edit ${label}: the function must return an array with the new text of each of the ${files.length} files. Nothing was written.`,
      );
    const blind = change.length === 0;
    const changes = files.map(({ path, text, exists }, index): ChangedText => {
      const after = results[index];
      if (typeof after !== "string")
        throw failure(
          `edit ${path}: the function returned ${after === null ? "null" : typeof after}, not the new text. Nothing was written.`,
        );
      return { path, before: text, after, exists, blind };
    });
    return save(label, changes);
  };

  const writeOnce = async (target: string, after: string): Promise<boolean | string> => {
    const reply = await send({ path: target, write: after });
    if (!("opened" in reply)) return reply.address ?? true;
    return save(
      target,
      reply.opened.map(({ path, text, exists }) => ({
        path,
        before: text,
        after,
        exists,
        blind: true,
      })),
    );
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

  /** Runs the work again when someone else wrote the file after it was opened. */
  const untilSaved = async <Result>(
    caller: string,
    work: () => Promise<Result>,
  ): Promise<Result> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof Error) || !ownErrors.has(error)) throw error;
        if (staleErrors.has(error) && attempt < maxAttempts) continue;
        // As in every QuickJS stack, the message is not a part of it.
        error.stack = caller;
        throw error;
      }
    }
  };
  /** The frame of our own function comes first. The script needs the line that called it. */
  const callerOf = (stack = ""): string =>
    stack
      .split("\n")
      .filter((line) => /^\s*at /u.test(line))
      .slice(1)
      .join("\n");

  return {
    async edit(
      target: string | readonly string[] | UncheckedWorkspaceEdit | null | undefined,
      change?: (text: never) => unknown,
    ) {
      const caller = callerOf(new Error("").stack);
      const single = typeof target === "string";
      const paths = single
        ? [target]
        : Array.isArray(target)
          ? (target as readonly string[])
          : undefined;
      if (paths === undefined || change === undefined) {
        if (paths !== undefined)
          throw new TypeError("Call edit(path, text => newText): a path and a function.");
        // Unlike a function, a change of the language server cannot run again on a changed file.
        try {
          return await applyWorkspaceEdit(target as UncheckedWorkspaceEdit | null | undefined);
        } catch (error) {
          if (error instanceof Error && ownErrors.has(error)) error.stack = caller;
          throw error;
        }
      }
      if (typeof change !== "function")
        throw new TypeError("Call edit(path, text => newText): a path and a function.");
      if (!single && change.length > 1)
        throw new TypeError(
          "The function gets one array: edit([a, b], ([textA, textB]) => [newA, newB]).",
        );
      return untilSaved(caller, () => changeOnce(paths, single, change as TextChange));
    },
    async write(
      target: string | { readonly path: string; readonly content: string } | null,
      content?: string,
    ) {
      const caller = callerOf(new Error("").stack);
      // Pi's own tool takes one object, and models know that form too.
      const { path: file, content: text } =
        typeof target === "object" && target !== null ? target : { path: target, content };
      if (typeof file !== "string" || typeof text !== "string")
        throw new TypeError("Call write(path, text): a path and the complete text.");
      return untilSaved(caller, () => writeOnce(file, text));
    },
  };
}
