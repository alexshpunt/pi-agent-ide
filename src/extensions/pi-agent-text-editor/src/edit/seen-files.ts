import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  FILE_TEXT_READ_EVENT,
  type FileTextRead,
  fileTextDigest,
  fileTextKeys,
} from "pi-agent-resource";

import type { TextEditCompletion } from "#src/api/edit-completion.ts";
import type { TextResourceSnapshot } from "#src/core/text-resources.ts";

/** The version of each file that this session read or wrote last, as a digest of its text. */
export class SeenFiles {
  private readonly digests = new Map<string, string>();

  constructor(pi: Pick<ExtensionAPI, "events" | "on">) {
    const unsubscribe = pi.events.on(FILE_TEXT_READ_EVENT, (event) => {
      const { keys, digest, complete } = event as FileTextRead;
      // After a partial read, the older version stays the one that the agent knows.
      for (const key of keys) if (complete || !this.digests.has(key)) this.digests.set(key, digest);
    });
    pi.on("session_start", () => {
      this.digests.clear();
    });
    pi.on("session_shutdown", () => {
      unsubscribe();
      this.digests.clear();
    });
  }

  /** Whether another program changed the file after this session saw it. */
  async isOutdated(file: TextResourceSnapshot, cwd: string): Promise<boolean> {
    if (!isTextFile(file.resolvedBy, file.source)) return false;
    const digest = file.existed ? fileTextDigest(file.content) : undefined;
    return !this.isKnown(await fileTextKeys(file.source, cwd), digest);
  }

  async saved(completion: TextEditCompletion): Promise<void> {
    if (!isTextFile(completion.resolvedBy, completion.resourceSource)) return;
    const keys = await fileTextKeys(completion.resourceSource, completion.cwd);
    const before = completion.beforePostProcessing ?? completion.before;
    const prior = completion.existed ? fileTextDigest(before.content) : undefined;
    // An edit of one place can succeed on a version that the agent did not see completely.
    if (!this.isKnown(keys, prior)) return;
    const saved = fileTextDigest(completion.after.content);
    for (const key of keys) this.digests.set(key, saved);
  }

  /** The first key is the path. Linux gives the inode of a replaced file to the next new file. */
  private isKnown([path = ""]: readonly string[], digest: string | undefined): boolean {
    return !this.digests.has(path) || this.digests.get(path) === digest;
  }
}

function isTextFile(resolvedBy: string, source: string): boolean {
  return resolvedBy === "filesystem" || source.startsWith("ssh://");
}
