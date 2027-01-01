import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface FakeLinearText {
  title: string;
  text: string;
  comments?: { id: string; body: string; parent?: { id: string } }[];
}

export interface FakeLinearState {
  /** Issues by their number, such as `ENG-7`, and documents by their id. */
  readonly texts: Readonly<Record<string, FakeLinearText>>;
  /** Another person changes a text after it was read this many times. */
  readonly edits?: Readonly<Record<string, { afterReads: number; text: string }>>;
}

/** Puts a program `linear-axi` into the folder that answers from this state. */
export async function installFakeLinear(folder: string, state: FakeLinearState) {
  const bin = path.join(folder, "bin");
  const file = path.join(folder, "linear.json");
  const program = path.join(bin, "linear-axi.mjs");
  await mkdir(bin, { recursive: true });
  await copyFile(path.join(import.meta.dirname, "fixtures/fake-linear-axi.mjs"), program);
  const command = path.join(bin, "linear-axi");
  await writeFile(command, `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`);
  await chmod(command, 0o755);
  await writeFile(file, JSON.stringify(state));
  return {
    environment: {
      FAKE_LINEAR_STATE: file,
      PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
    },
    text: async (id: string): Promise<FakeLinearText | undefined> =>
      (JSON.parse(await readFile(file, "utf8")) as FakeLinearState).texts[id],
  };
}
