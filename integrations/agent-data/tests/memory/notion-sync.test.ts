import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  mirrorToNotion,
  readCommittedRecords,
  type CommittedRecord,
  type NotionLike,
} from "#agent-data/memory/notion-sync.ts";
import { git, temporaryFolder } from "#agent-data-tests/support.ts";
import { catalog, record } from "./support.ts";

type Props = Record<
  string,
  {
    rich_text?: { text: { content: string } }[];
    title?: { text: { content: string } }[];
    multi_select?: unknown;
  }
>;

interface Row {
  id: string;
  properties: Props;
  markdown: string;
  edited: string;
  trashed?: boolean;
}

const plain = (property: Props[string] | undefined): string =>
  (property?.rich_text ?? property?.title ?? []).map((part) => part.text.content).join("");

/** A data source held in memory, with Notion's minute-rounded last_edited_time. */
function fakeNotion(clock: { now: number }) {
  const rows = new Map<string, Row>();
  const calls: string[] = [];
  const schema: Record<string, { type: string }> = { Name: { type: "title" } };
  let next = 1;
  const minute = (): string => new Date(Math.floor(clock.now / 60_000) * 60_000).toISOString();
  const view = (row: Row) => ({
    object: "page",
    id: row.id,
    last_edited_time: row.edited,
    properties: Object.fromEntries(
      Object.entries(row.properties).map(([name, value]) => [
        name,
        {
          ...value,
          ...(value.rich_text && {
            rich_text: value.rich_text.map((part) => ({ ...part, plain_text: part.text.content })),
          }),
          ...(value.title && {
            title: value.title.map((part) => ({ ...part, plain_text: part.text.content })),
          }),
        },
      ]),
    ),
  });
  const client: NotionLike = {
    dataSources: {
      retrieve: () => Promise.resolve({ properties: schema }),
      update: ({ properties }) => {
        calls.push("schema");
        for (const [name, config] of Object.entries(properties)) {
          schema[name] = { type: Object.keys(config as object)[0] ?? "" };
        }
        return Promise.resolve({});
      },
      query: ({ start_cursor }) => {
        const live = [...rows.values()].filter((row) => !row.trashed).map(view);
        const start = Number(start_cursor ?? 0);
        return Promise.resolve({
          results: live.slice(start, start + 2),
          has_more: start + 2 < live.length,
          next_cursor: String(start + 2),
        });
      },
    },
    pages: {
      create: ({ properties, markdown }) => {
        calls.push("create");
        const id = `p${next++}`;
        rows.set(id, {
          id,
          properties: properties as Props,
          markdown: markdown as string,
          edited: minute(),
        });
        return Promise.resolve({});
      },
      update: ({ page_id, properties, in_trash }) => {
        calls.push(in_trash ? "trash" : "update");
        const row = rows.get(page_id as string) as Row;
        if (in_trash) row.trashed = true;
        if (properties) Object.assign(row.properties, properties);
        row.edited = minute();
        return Promise.resolve({});
      },
      updateMarkdown: ({ page_id, replace_content }) => {
        calls.push("markdown");
        const row = rows.get(page_id as string) as Row;
        row.markdown = (replace_content as { new_str: string }).new_str;
        row.edited = minute();
        return Promise.resolve({});
      },
    },
  };
  return { client, rows, calls, schema };
}

describe("notion mirror", () => {
  it("reads committed records only and reports invalid files", async () => {
    const { folder: repo, dispose } = await temporaryFolder("notion");
    try {
      const put = async (file: string, text: string): Promise<void> => {
        await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
        await writeFile(path.join(repo, file), text);
      };
      await put("memory/toys/_catalog.md", catalog("Toys."));
      await put("memory/toys/kite.md", record("Kite"));
      await put("memory/broken.md", "no header");
      await put("seed/raw.md", record("Not memory"));
      git(repo, "init", "--quiet");
      git(repo, "-c", "user.name=T", "-c", "user.email=t@e", "add", "-A");
      git(repo, "-c", "user.name=T", "-c", "user.email=t@e", "commit", "--quiet", "-m", "seed");
      await put("memory/toys/uncommitted.md", record("Draft"));

      const { records, skipped } = await readCommittedRecords(repo, "memory");
      expect(records.map(({ path: file, kind, catalog: folder }) => [file, kind, folder])).toEqual([
        ["toys/_catalog.md", "catalog", "toys"],
        ["toys/kite.md", "fact", "toys"],
      ]);
      expect(skipped.join()).toContain("broken.md:");
      expect(
        (await readCommittedRecords(repo, "./memory/")).records.map(({ path: file }) => file),
      ).toEqual(["toys/_catalog.md", "toys/kite.md"]);
      expect(
        (await readCommittedRecords(repo, ".")).skipped.some((problem) =>
          problem.startsWith("memory/toys/kite.md"),
        ),
      ).toBe(true);
      // oxlint-disable-next-line repo/no-parent-paths -- a store that escapes the repository
      await expect(readCommittedRecords(repo, "../elsewhere")).rejects.toThrow(
        /inside the repository/u,
      );
    } finally {
      await dispose();
    }
  });

  it("mirrors creates, edits, manual edits and deletions, and writes nothing when unchanged", async () => {
    const clock = { now: Date.parse("2026-11-22T10:00:10Z") };
    const { client, rows, calls, schema } = fakeNotion(clock);
    const now = (): Date => new Date(clock.now);
    const sync = (records: CommittedRecord[]) =>
      mirrorToNotion({ client, dataSourceId: "ds", records, repositoryName: "data", now });
    const kite: CommittedRecord = {
      path: "toys/kite.md",
      catalog: "toys",
      kind: "fact",
      summary: "Kite",
      date: "2026-01-02",
      source_session: "demo",
      tags: ["toys", "a,b"],
      body: "Quote.",
      revision: "r1",
    };
    const ball = { ...kite, path: "toys/ball.md", summary: "Ball", revision: "b1" };

    expect(await sync([kite, ball])).toEqual({ created: 2, updated: 0, trashed: 0, unchanged: 0 });
    expect(Object.keys(schema)).toEqual(expect.arrayContaining(["Revision", "Synced"]));
    const page = [...rows.values()].find(
      (row) => plain(row.properties.Path) === "toys/kite.md",
    ) as Row;
    expect(plain(page.properties.Name)).toBe("Kite");
    expect(page.properties.Tags.multi_select).toEqual([{ name: "toys" }, { name: "a b" }]);
    expect(page.markdown).toBe(
      "> Read-only mirror of `toys/kite.md` in data. Edits here are overwritten.\n\nQuote.\n",
    );

    clock.now += 30 * 60_000;
    calls.length = 0;
    expect(await sync([kite, ball])).toEqual({ created: 0, updated: 0, trashed: 0, unchanged: 2 });
    expect(calls).toEqual([]);

    clock.now += 5 * 60_000;
    page.markdown = "Manual edit";
    page.edited = new Date(clock.now).toISOString();
    clock.now += 30 * 60_000;
    const edited = { ...kite, summary: "Kite, revised", revision: "r2" };
    expect(await sync([edited, ball])).toEqual({
      created: 0,
      updated: 1,
      trashed: 0,
      unchanged: 1,
    });
    expect(plain(page.properties.Name)).toBe("Kite, revised");

    clock.now += 5 * 60_000;
    page.markdown = "Another manual edit";
    page.edited = new Date(clock.now).toISOString();
    clock.now += 30 * 60_000;
    expect(await sync([edited, ball])).toEqual({
      created: 0,
      updated: 1,
      trashed: 0,
      unchanged: 1,
    });
    expect(page.markdown).toContain("Quote.");

    clock.now += 30 * 60_000;
    expect(await sync([edited])).toEqual({ created: 0, updated: 0, trashed: 1, unchanged: 1 });
  });
});
