import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { classifyPath, parseMetadata, splitRecord, type RecordMetadata } from "./record.ts";

const run = promisify(execFile);
const OWN_EDIT_MS = 60_000;
const git = async (cwd: string, args: readonly string[]): Promise<string> =>
  (await run("git", ["-C", cwd, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout;

/** Properties the mirror needs besides the title, with their Notion configuration. */
export const MIRROR_PROPERTIES: Readonly<Record<string, Record<string, object>>> = {
  Path: { rich_text: {} },
  Catalog: { select: {} },
  Kind: { select: {} },
  Date: { date: {} },
  Session: { rich_text: {} },
  Tags: { multi_select: {} },
  Revision: { rich_text: {} },
  Synced: { date: {} },
};

/** A record committed at HEAD, as the mirror shows it. */
export interface CommittedRecord extends RecordMetadata {
  readonly path: string;
  readonly catalog: string;
  /** The Git blob of the record, which changes with its text. */
  readonly revision: string;
  readonly body: string;
}

/**
 * Read the records committed at HEAD under `store`. Invalid files are reported and left out,
 * so the mirror never shows a record that recall would reject.
 */
export async function readCommittedRecords(
  repository: string,
  store: string,
): Promise<{ readonly records: CommittedRecord[]; readonly skipped: string[] }> {
  const directory = path.posix.normalize(store).replace(/\/+$/u, "");
  // oxlint-disable-next-line repo/no-parent-paths -- the check that the store stays inside the repository
  if (directory === ".." || directory.startsWith("../") || path.posix.isAbsolute(directory)) {
    throw new Error("The store must be a directory inside the repository.");
  }
  const prefix = directory === "." ? "" : `${directory}/`;
  const listing = await git(repository, [
    "ls-tree",
    "-r",
    "-z",
    "--full-name",
    "HEAD",
    "--",
    prefix || ".",
  ]);
  const files = listing
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta = "", fullPath = ""] = line.split("\t");
      const [, type = "", blob = ""] = meta.split(" ");
      return { type, blob, path: fullPath.slice(prefix.length) };
    })
    .filter(({ type, path: file }) => type === "blob" && file.endsWith(".md"));
  const contents = await readBlobs(
    repository,
    files.map(({ blob }) => blob),
  );
  const records: CommittedRecord[] = [];
  const skipped: string[] = [];
  for (const [index, { path: file, blob }] of files.entries()) {
    try {
      const { catalog, directory: folder } = classifyPath(file);
      const { yaml, body } = splitRecord(contents[index] ?? "");
      records.push({
        path: file,
        catalog: folder ?? "root",
        revision: blob,
        body,
        ...parseMetadata(yaml, catalog),
      });
    } catch (error) {
      skipped.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { records, skipped };
}

/** How much of git's stderr a failure message keeps: the end, where the error is. */
const STDERR_TAIL = 4096;

/** Read blobs through one `git cat-file --batch` process. */
function readBlobs(repository: string, blobs: readonly string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", repository, "cat-file", "--batch"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let errors = "";
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    // An inherited stderr would draw over a running TUI; the failure carries it instead.
    child.stderr.on("data", (chunk: Buffer) => {
      errors = (errors + chunk.toString("utf8")).slice(-STDERR_TAIL);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`git cat-file exited with ${code}: ${errors.trim()}`));
        return;
      }
      const output = Buffer.concat(chunks);
      const texts: string[] = [];
      let offset = 0;
      for (const blob of blobs) {
        const end = output.indexOf(10, offset);
        const [sha, type, size] = output.toString("utf8", offset, end).split(" ");
        if (sha !== blob || type !== "blob") {
          reject(new Error(`Unexpected git object for ${blob}`));
          return;
        }
        texts.push(output.toString("utf8", end + 1, end + 1 + Number(size)));
        offset = end + 1 + Number(size) + 1;
      }
      resolve(texts);
    });
    child.stdin.end(blobs.map((blob) => `${blob}\n`).join(""));
  });
}

/** Push the store repository when it has local commits. Returns the number of pushed commits. */
export async function pushRepository(repository: string): Promise<number> {
  await git(repository, ["fetch", "--quiet"]);
  const [ahead = 0, behind = 0] = (
    await git(repository, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])
  )
    .trim()
    .split(/\s+/u)
    .map(Number);
  if (behind) {
    throw new Error(`The repository is ${behind} commit(s) behind its upstream; merge it first.`);
  }
  if (ahead) await git(repository, ["push", "--quiet"]);
  return ahead;
}

interface NotionProperty {
  readonly type?: string;
  readonly rich_text?: readonly { readonly plain_text: string }[];
  readonly title?: readonly { readonly plain_text: string }[];
  readonly date?: { readonly start?: string } | null;
}

interface NotionPage {
  readonly object: string;
  readonly id: string;
  readonly last_edited_time: string;
  readonly properties: Readonly<Partial<Record<string, NotionProperty>>>;
}

/** The part of the Notion client the mirror uses. */
export interface NotionLike {
  readonly dataSources: {
    retrieve(args: { data_source_id: string }): Promise<{
      properties: Partial<Record<string, { type: string }>>;
    }>;
    update(args: { data_source_id: string; properties: Record<string, unknown> }): Promise<unknown>;
    query(args: { data_source_id: string; page_size: number; start_cursor?: string }): Promise<{
      results: { object: string }[];
      has_more: boolean;
      next_cursor: string | null;
    }>;
  };
  readonly pages: {
    create(args: Record<string, unknown>): Promise<unknown>;
    update(args: Record<string, unknown>): Promise<unknown>;
    updateMarkdown(args: Record<string, unknown>): Promise<unknown>;
  };
}

const text = (content: string): { type: "text"; text: { content: string } }[] =>
  content ? [{ type: "text", text: { content: content.slice(0, 2000) } }] : [];
const plain = (property: NotionProperty | undefined): string =>
  (property?.rich_text ?? property?.title ?? []).map((part) => part.plain_text).join("");
const option = (name: string): string => name.replaceAll(",", " ").slice(0, 100);

function properties(
  record: CommittedRecord,
  titleName: string,
  synced: string,
): Record<string, object> {
  return {
    [titleName]: { title: text(record.summary) },
    Path: { rich_text: text(record.path) },
    Catalog: { select: { name: option(record.catalog) } },
    Kind: { select: { name: record.kind } },
    Date: { date: record.date ? { start: record.date } : null },
    Session: { rich_text: text(record.source_session ?? "") },
    Tags: {
      multi_select: [...new Set(record.tags.map(option))].map((name) => ({ name })),
    },
    Revision: { rich_text: text(record.revision) },
    Synced: { date: { start: synced } },
  };
}

function markdown(record: CommittedRecord, repositoryName: string): string {
  return `> Read-only mirror of \`${record.path}\` in ${repositoryName}. Edits here are overwritten.\n\n${record.body.trim()}\n`;
}

/** Add missing mirror properties to the data source. Returns the name of its title property. */
export async function ensureSchema(client: NotionLike, dataSourceId: string): Promise<string> {
  const source = await client.dataSources.retrieve({ data_source_id: dataSourceId });
  const missing = Object.fromEntries(
    Object.entries(MIRROR_PROPERTIES).filter(([name]) => source.properties[name] === undefined),
  );
  for (const [name, config] of Object.entries(MIRROR_PROPERTIES)) {
    const existing = source.properties[name];
    const expected = Object.keys(config)[0];
    if (existing && existing.type !== expected) {
      throw new Error(`Notion property ${name} must be ${expected}, not ${existing.type}.`);
    }
  }
  if (Object.keys(missing).length > 0) {
    await client.dataSources.update({ data_source_id: dataSourceId, properties: missing });
  }
  const title = Object.entries(source.properties).find(
    ([, property]) => property?.type === "title",
  );
  if (!title) throw new Error("The Notion data source has no title property.");
  return title[0];
}

async function listPages(client: NotionLike, dataSourceId: string): Promise<NotionPage[]> {
  const pages: NotionPage[] = [];
  let cursor: string | undefined;
  do {
    const response = await client.dataSources.query({
      data_source_id: dataSourceId,
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    pages.push(...(response.results.filter((page) => page.object === "page") as NotionPage[]));
    cursor = response.has_more && response.next_cursor ? response.next_cursor : undefined;
  } while (cursor);
  return pages;
}

export interface MirrorCounts {
  created: number;
  updated: number;
  trashed: number;
  unchanged: number;
}

/**
 * Make the Notion data source mirror `records`: one page per record path. A page is rewritten
 * when its record changed or when someone edited it after the last sync; pages without a
 * record are moved to the trash. A run without changes writes nothing.
 */
export async function mirrorToNotion({
  client,
  dataSourceId,
  records,
  repositoryName,
  now = () => new Date(),
}: {
  readonly client: NotionLike;
  readonly dataSourceId: string;
  readonly records: readonly CommittedRecord[];
  readonly repositoryName: string;
  readonly now?: () => Date;
}): Promise<MirrorCounts> {
  const titleName = await ensureSchema(client, dataSourceId);
  const byPath = new Map<string, NotionPage>();
  const stale: NotionPage[] = [];
  for (const page of await listPages(client, dataSourceId)) {
    const pagePath = plain(page.properties.Path);
    if (!pagePath || byPath.has(pagePath)) stale.push(page);
    else byPath.set(pagePath, page);
  }
  const counts: MirrorCounts = { created: 0, updated: 0, trashed: 0, unchanged: 0 };
  for (const record of records) {
    const page = byPath.get(record.path);
    byPath.delete(record.path);
    if (!page) {
      await client.pages.create({
        parent: { type: "data_source_id", data_source_id: dataSourceId },
        properties: properties(record, titleName, now().toISOString()),
        markdown: markdown(record, repositoryName),
      });
      counts.created++;
      continue;
    }
    const synced = page.properties.Synced?.date?.start;
    // Notion rounds last_edited_time down to the minute, so allow the sync's own write a minute.
    const editedLater =
      !synced || Date.parse(page.last_edited_time) - Date.parse(synced) > OWN_EDIT_MS;
    if (plain(page.properties.Revision) === record.revision && !editedLater) {
      counts.unchanged++;
      continue;
    }
    await client.pages.updateMarkdown({
      page_id: page.id,
      type: "replace_content",
      replace_content: {
        new_str: markdown(record, repositoryName),
        allow_deleting_content: true,
      },
    });
    // Synced is written last, so the page's own last edit never counts as a manual one.
    await client.pages.update({
      page_id: page.id,
      properties: properties(record, titleName, now().toISOString()),
    });
    counts.updated++;
  }
  for (const page of [...stale, ...byPath.values()]) {
    await client.pages.update({ page_id: page.id, in_trash: true });
    counts.trashed++;
  }
  return counts;
}
