import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";

import type { CallState } from "#src/codemode/call-state.ts";
import { type ChangedFile, diffText } from "./diff-text.ts";

/** Scripts whose hook did not come, for example because the user switched the hooks off. */
const MAX_SCRIPTS = 20;

/** The details of a nested call that saved files. */
const SavedFiles = Type.Object({
  results: Type.Array(
    Type.Object({
      path: Type.String(),
      created: Type.Boolean(),
      before: Type.String(),
      after: Type.String(),
    }),
  ),
});

/** What the scripts of an agent changed, until the agent shows it. */
export class ChangedFiles {
  readonly #scripts = new Map<string, Map<string, ChangedFile>>();

  /** Remembers the files that a nested call of the script changed. */
  add(script: string, { result, status }: CallState): void {
    const details = result?.details;
    if (status === "in_progress" || !Value.Check(SavedFiles, details)) return;
    const files = this.#scripts.get(script) ?? new Map<string, ChangedFile>();
    this.#scripts.set(script, files);
    for (const { path: file, created, before, after } of details.results) {
      const first = files.get(file);
      files.set(file, {
        path: shortPath(file),
        before: first === undefined ? (created ? null : before) : first.before,
        after,
      });
    }
    const [oldest] = this.#scripts.keys();
    if (this.#scripts.size > MAX_SCRIPTS && oldest !== undefined) this.#scripts.delete(oldest);
  }

  /** The diff of the script, and forgets it. Empty without changes. */
  takeDiff(script: string): string {
    const diff = diffText([...(this.#scripts.get(script)?.values() ?? [])]);
    this.#scripts.delete(script);
    return diff;
  }
}

function shortPath(file: string): string {
  const folder = `${process.cwd()}${path.sep}`;
  return file.startsWith(folder) ? file.slice(folder.length) : file;
}
