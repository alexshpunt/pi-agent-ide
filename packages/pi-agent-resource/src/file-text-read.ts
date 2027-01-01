import { createHash } from "node:crypto";
import { resourceAccesses } from "./resource-access.ts";

/** A script got the complete text of a file. */
export const FILE_TEXT_READ_EVENT = "pi-agent-resource:file-text-read";
export interface FileTextRead {
  readonly keys: readonly string[];
  readonly digest: string;
}

/** Hash a snapshot for the whole-file write guard. */
export function fileTextDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Use the same canonical paths and aliases as the editor's resource scheduler. */
export async function fileTextKeys(source: string, cwd: string): Promise<readonly string[]> {
  return (await resourceAccesses(source, cwd, "read").catch(() => [])).map(
    ({ resource }) => resource,
  );
}
