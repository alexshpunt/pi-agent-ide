import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TaskProvider } from "#agent-data/providers.ts";
import { expectCode } from "#agent-data-tests/support.ts";

export interface Opened<T> {
  readonly provider: T;
  readonly dispose: () => Promise<void>;
}

/** Two status names the provider under test accepts, such as a team's workflow states. */
export interface ContractStatuses {
  readonly open: string;
  readonly closed: string;
}

/** What a provider may do differently from the local one. */
export interface ContractOptions {
  readonly statuses?: ContractStatuses;
  /** False when the service's own text search ignores labels. */
  readonly searchesLabels?: boolean;
  /** False when the service posts a comment as its own user, whatever author the caller names. */
  readonly keepsCommentAuthor?: boolean;
}

/**
 * The contract every task provider keeps. A provider test opens a fresh, empty provider for each
 * case; Linear and Supabase providers run the same suite.
 */
export function describeTaskProviderContract(
  label: string,
  open: () => Promise<Opened<TaskProvider>>,
  options: ContractOptions = {},
): void {
  const statuses = options.statuses ?? { open: "Backlog", closed: "Done" };
  const searchesLabels = options.searchesLabels ?? true;
  const keepsCommentAuthor = options.keepsCommentAuthor ?? true;
  describe(`${label}: task provider contract`, () => {
    let opened: Opened<TaskProvider>;
    let tasks: TaskProvider;
    beforeEach(async () => {
      opened = await open();
      tasks = opened.provider;
    });
    afterEach(() => opened.dispose());

    it("creates a task that reads back with the same fields", async () => {
      const { task } = await tasks.create({
        title: "Fix the parser",
        description: "Line one\n\n```\n---\n```\nTrailing  ",
        labels: ["bug", "parser"],
        assignee: "alex",
      });
      expect(task.id).toMatch(/^[A-Z][A-Z0-9]*-[1-9]\d*$/u);
      expect(task).toMatchObject({
        title: "Fix the parser",
        description: "Line one\n\n```\n---\n```\nTrailing  ",
        labels: ["bug", "parser"],
        assignee: "alex",
      });
      expect(typeof task.version).toBe("number");
      expect(task.status.length).toBeGreaterThan(0);
      expect(Date.parse(task.createdAt)).not.toBeNaN();
      expect(await tasks.get(task.id)).toEqual(task);
      expect(await tasks.get(task.id.toLowerCase())).toEqual(task);
    });

    it("keeps titles and labels that look like YAML or Markdown syntax", async () => {
      const title = `"quoted": # not a comment --- [x] {y} 'z' ünï ${"long ".repeat(40)}`;
      const { task } = await tasks.create({ title, labels: ["a: b", "- c", "#d", "true", "123"] });
      expect(await tasks.get(task.id)).toMatchObject({
        title,
        labels: ["a: b", "- c", "#d", "true", "123"],
      });
    });

    it("gives every new task its own identifier", async () => {
      const created = await Promise.all(
        ["a", "b", "c", "d"].map((title) => tasks.create({ title })),
      );
      expect(new Set(created.map(({ task }) => task.id)).size).toBe(4);
    });

    it("fails with stable codes for missing and malformed tasks", async () => {
      const { task } = await tasks.create({ title: "Anchor" });
      const prefix = task.id.slice(0, task.id.indexOf("-"));
      await expectCode(tasks.get(`${prefix}-999999`), "AGENT_DATA_TASK_NOT_FOUND");
      await expectCode(
        tasks.update(`${prefix}-999999`, { title: "x" }),
        "AGENT_DATA_TASK_NOT_FOUND",
      );
      await expectCode(tasks.comments(`${prefix}-999999`), "AGENT_DATA_TASK_NOT_FOUND");
      await expectCode(
        tasks.addComment(`${prefix}-999999`, { body: "x", author: "a" }),
        "AGENT_DATA_TASK_NOT_FOUND",
      );
      await expectCode(tasks.get("not an id"), "AGENT_DATA_INVALID_ARGUMENT");
      await expectCode(tasks.create({ title: "" }), "AGENT_DATA_INVALID_ARGUMENT");
      await expectCode(tasks.create({ title: "two\nlines" }), "AGENT_DATA_INVALID_ARGUMENT");
    });

    it("updates fields, counts versions and ignores changes that alter nothing", async () => {
      const { task } = await tasks.create({ title: "Old", labels: ["a"], assignee: "alex" });
      const updated = (
        await tasks.update(task.id, {
          title: "New",
          status: statuses.closed,
          labels: ["b", "b", "c"],
          description: "Body",
        })
      ).task;
      expect(updated).toMatchObject({
        title: "New",
        status: statuses.closed,
        labels: ["b", "c"],
        description: "Body",
        assignee: "alex",
      });
      expect(updated.version).toBeGreaterThan(task.version);
      expect(updated.createdAt).toBe(task.createdAt);
      const same = (await tasks.update(task.id, { title: "New", status: statuses.closed })).task;
      expect(same.version).toBe(updated.version);
      expect(same.updatedAt).toBe(updated.updatedAt);
      const cleared = (await tasks.update(task.id, { assignee: null })).task;
      expect(cleared.assignee).toBeUndefined();
      expect(cleared.version).toBeGreaterThan(updated.version);
      expect(await tasks.get(task.id)).toEqual(cleared);
    });

    it("refuses a change based on an outdated version and changes nothing", async () => {
      const { task } = await tasks.create({ title: "One" });
      const second = (await tasks.update(task.id, { title: "Two" })).task;
      await expectCode(
        tasks.update(task.id, { title: "Three" }, { expectedVersion: task.version }),
        "AGENT_DATA_CONFLICT",
      );
      expect((await tasks.get(task.id)).title).toBe("Two");
      const saved = await tasks.update(
        task.id,
        { title: "Three" },
        { expectedVersion: second.version },
      );
      expect(saved.task.title).toBe("Three");
      expect(saved.task.version).toBeGreaterThan(second.version);
    });

    it("lists newest first, filters and pages without gaps or repeats", async () => {
      const ids: string[] = [];
      for (const [title, status, label] of [
        ["Alpha parser", statuses.open, "bug"],
        ["Beta renderer", statuses.closed, "feature"],
        ["Gamma parser", statuses.closed, "bug"],
        ["Delta cache", statuses.open, "feature"],
        ["Epsilon docs", statuses.closed, "docs"],
      ]) {
        ids.push((await tasks.create({ title, status, labels: [label] })).task.id);
      }
      const all = (await tasks.list()).tasks;
      expect(all.map((task) => task.id)).toEqual([...ids].reverse());
      expect(
        (await tasks.list({ status: statuses.closed.toLowerCase() })).tasks.map(
          (task) => task.title,
        ),
      ).toEqual(["Epsilon docs", "Gamma parser", "Beta renderer"]);
      expect((await tasks.list({ label: "BUG" })).tasks.map((task) => task.title)).toEqual([
        "Gamma parser",
        "Alpha parser",
      ]);
      expect((await tasks.list({ query: "parser done" })).tasks).toEqual([]);
      expect(
        (await tasks.list({ query: "parser", status: statuses.closed })).tasks.map(
          (task) => task.title,
        ),
      ).toEqual(["Gamma parser"]);
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await tasks.list({ limit: 2, ...(cursor === undefined ? {} : { cursor }) });
        expect(page.tasks.length).toBeLessThanOrEqual(2);
        seen.push(...page.tasks.map((task) => task.id));
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      expect(seen).toEqual([...ids].reverse());
    });

    it("searches the title, description and labels by words", async () => {
      await tasks.create({ title: "Unrelated" });
      const { task } = await tasks.create({
        title: "Cache invalidation",
        description: "Stale entries survive a restart.",
        labels: ["perf"],
      });
      expect((await tasks.search("stale restart")).map((found) => found.id)).toEqual([task.id]);
      if (searchesLabels)
        expect((await tasks.search("PERF cache")).map((found) => found.id)).toEqual([task.id]);
      expect(await tasks.search("nonexistentword")).toEqual([]);
    });

    it("keeps comments in order with their authors", async () => {
      const { task } = await tasks.create({ title: "Talk" });
      expect(await tasks.comments(task.id)).toEqual([]);
      const first = (
        await tasks.addComment(task.id, { body: "First\n\nwith a gap", author: "alex" })
      ).comment;
      const second = (await tasks.addComment(task.id, { body: "Second", author: "agent" })).comment;
      expect(first.id).not.toBe(second.id);
      expect(await tasks.comments(task.id)).toEqual([first, second]);
      expect(first).toMatchObject({ body: "First\n\nwith a gap" });
      if (keepsCommentAuthor) expect(first.author).toBe("alex");
      expect(first.author.length).toBeGreaterThan(0);
      await expectCode(
        tasks.addComment(task.id, { body: "  ", author: "a" }),
        "AGENT_DATA_INVALID_ARGUMENT",
      );
    });
  });
}
