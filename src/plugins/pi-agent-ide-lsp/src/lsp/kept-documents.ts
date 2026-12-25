import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

/** A document lease and the file it was opened from. */
export interface KeptDocument {
  readonly source: string;
  readonly release: () => void;
}

/** A kept document follows its file, and only local files can be watched. */
export function canKeep(source: string): boolean {
  return !source.startsWith("ssh://");
}

interface Entry {
  readonly document: KeptDocument;
  /** The latest read of the file, so an older one that ends later is dropped. */
  reads: number;
}

/**
 * Documents a cut search leaves open for a later operation. A server ignores disk changes of an
 * open file, and other sessions of a shared server would get answers from the old text, so while
 * a document is kept its file is watched and every change published.
 */
export class KeptDocuments {
  private readonly entries = new Map<string, Entry>();
  private readonly watchers = new Map<string, FSWatcher>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly publish: (uri: string, text: string) => void) {}

  /**
   * Hold these leases for `delayMs` from now; the delay restarts for the documents already kept,
   * so they close together. A document whose file cannot be watched is released at once.
   */
  keep(documents: ReadonlyMap<string, KeptDocument>, delayMs: number): void {
    for (const [uri, document] of documents) {
      this.entries.get(uri)?.document.release();
      this.entries.delete(uri);
      if (!canKeep(document.source) || !this.watchFolder(path.dirname(document.source))) {
        document.release();
        continue;
      }
      this.entries.set(uri, { document, reads: 0 });
      // The file may have been written while the operation ran.
      void this.follow(uri);
    }
    clearTimeout(this.timer);
    // The timer must not keep Pi alive; shutdown ends it earlier.
    this.timer = setTimeout(() => this.release(), delayMs);
    this.timer.unref();
    this.sweep();
  }

  /** The kept documents, with the source each was opened from. */
  list(): readonly (readonly [uri: string, source: string])[] {
    return [...this.entries].map(([uri, { document }]) => [uri, document.source] as const);
  }

  has(uri: string): boolean {
    return this.entries.has(uri);
  }

  /** Release one kept document, such as one an operation takes over, or all of them. */
  release(uri?: string): void {
    for (const key of uri === undefined ? [...this.entries.keys()] : [uri]) {
      const entry = this.entries.get(key);
      this.entries.delete(key);
      entry?.document.release();
    }
    this.sweep();
  }

  private watchFolder(folder: string): boolean {
    if (this.watchers.has(folder)) return true;
    try {
      // The folder, not the file: a file replaced by a rename stays watched.
      const watcher = watch(folder, { persistent: false }, (_event, name) =>
        this.changed(folder, name),
      );
      watcher.on("error", () => {
        for (const [uri, { document }] of this.entries)
          if (path.dirname(document.source) === folder) this.release(uri);
      });
      this.watchers.set(folder, watcher);
      return true;
    } catch {
      return false;
    }
  }

  private changed(folder: string, name: string | null): void {
    for (const [uri, { document }] of this.entries) {
      if (path.dirname(document.source) !== folder) continue;
      // Without a name, or with the folder's own, any of its files may have changed.
      const named = name !== null && name !== path.basename(folder);
      if (!named || name === path.basename(document.source)) void this.follow(uri);
    }
  }

  private async follow(uri: string): Promise<void> {
    const entry = this.entries.get(uri);
    if (!entry) return;
    const read = ++entry.reads;
    const text = await readFile(entry.document.source, "utf8").catch(() => undefined);
    // Taken over, released, kept anew or written again while the file was read.
    if (this.entries.get(uri) !== entry || entry.reads !== read) return;
    if (text === undefined) this.release(uri);
    else this.publish(uri, text);
  }

  /** End the watchers, and the delay, that no kept document needs any more. */
  private sweep(): void {
    const folders = new Set(
      [...this.entries.values()].map(({ document }) => path.dirname(document.source)),
    );
    for (const [folder, watcher] of this.watchers) {
      if (folders.has(folder)) continue;
      watcher.close();
      this.watchers.delete(folder);
    }
    if (this.entries.size > 0) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
