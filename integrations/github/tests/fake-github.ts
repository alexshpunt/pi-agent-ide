import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface FakeGitHubState {
  /** What GitHub answers for an endpoint, such as `repos/acme/shop/issues/7`. */
  readonly texts?: Readonly<Record<string, unknown>>;
  readonly search?: readonly unknown[];
  /** Each write ends with this HTTP status. */
  readonly writeStatus?: number;
  /** Another person changes a text after it was read this many times. */
  readonly edits?: Readonly<Record<string, { afterReads: number; change: unknown }>>;
}

/** Puts a program `gh` into the folder that answers from this state. */
export async function installFakeGitHub(folder: string, state: FakeGitHubState) {
  const bin = path.join(folder, "bin");
  const file = path.join(folder, "github.json");
  await mkdir(bin, { recursive: true });
  await copyFile(path.join(import.meta.dirname, "fixtures/fake-gh.mjs"), path.join(bin, "gh.mjs"));
  await writeFile(
    path.join(bin, "gh"),
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, "gh.mjs")}" "$@"\n`,
  );
  await chmod(path.join(bin, "gh"), 0o755);
  await writeFile(file, JSON.stringify({ texts: {}, search: [], ...state }));
  return {
    environment: {
      FAKE_GH_STATE: file,
      PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
    },
    text: async (endpoint: string): Promise<unknown> => {
      const { texts } = JSON.parse(await readFile(file, "utf8")) as FakeGitHubState;
      return texts?.[endpoint];
    },
  };
}
