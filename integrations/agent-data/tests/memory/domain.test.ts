import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { addressOf, parseAddress } from "#agent-data/memory/address.ts";
import { MemoryDomain } from "#agent-data/memory/domain.ts";
import { fileAccessDenial } from "#agent-data/memory/guard.ts";
import { RECORD_FORM } from "#agent-data/memory/record.ts";
import { git } from "#agent-data-tests/support.ts";
import { catalog, memoryFixture, plainStore, record } from "./support.ts";

vi.setConfig({ testTimeout: 60_000 });

async function expectMemoryCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toMatchObject({ name: "MemoryError", code });
}

describe("memory addresses", () => {
  it("parses addresses and maps files to them", () => {
    expect(parseAddress("memory://")).toEqual({ kind: "store" });
    expect(parseAddress("memory://toys")).toEqual({ kind: "name", name: "toys" });
    expect(parseAddress("memory://toys/")).toEqual({ kind: "catalog", catalog: "toys" });
    expect(parseAddress("memory://toys/kite.md")).toEqual({
      kind: "record",
      catalog: "toys",
      name: "kite",
    });
    expect(parseAddress("memory://toys/_catalog")).toEqual({
      kind: "catalog-record",
      catalog: "toys",
    });
    expect(parseAddress("memory://?query=blue%20kite")).toEqual({
      kind: "texts",
      query: "blue kite",
    });
    expect(parseAddress("memory://toys/*")).toEqual({ kind: "texts", catalog: "toys", query: "" });
    for (const bad of [
      "memory://toys?query=",
      "memory://?limit=2",
      "memory://Toys",
      "memory://a/b/c",
      "memory://toys/Bad Name",
      // oxlint-disable-next-line repo/no-parent-paths -- an address that escapes the store
      "memory://../x",
    ]) {
      expect(() => parseAddress(bad)).toThrow(
        expect.objectContaining({ code: "MEMORY_ADDRESS_INVALID" }),
      );
    }
    expect(addressOf("toys/kite.md")).toBe("memory://toys/kite");
    expect(addressOf("toys/_catalog.md")).toBe("memory://toys/_catalog");
  });
});

describe("memory domain over the local provider", () => {
  it("lists the store and a catalog, and reads records", async () => {
    const { domain, put, dispose } = await memoryFixture();
    try {
      await put("toys/broken.md", "no header");
      const index = (await domain.read("memory://")).text;
      expect(index).toContain("memory://toys (2 records): Toys and where they are.");
      const listing = (await domain.read("memory://toys")).text;
      expect(listing).toContain("memory://toys/kite · fact · Where the blue kite is stored.");
      expect(listing).toContain("memory://toys/broken · invalid: MEMORY_FRONT_MATTER_MISSING");
      expect((await domain.read("memory://toys/kite")).text).toBe(record());
      await expectMemoryCode(domain.read("memory://toys/ball"), "MEMORY_NOT_FOUND");
    } finally {
      await dispose();
    }
  });

  it("gives the complete records with all words, each line with its address", async () => {
    const { domain, put, dispose } = await memoryFixture();
    try {
      await put("toys/ball.md", record("Where the round ball is stored."));
      const address = "memory://toys/ball";
      const complete = record("Where the round ball is stored.")
        .trimEnd()
        .split("\n")
        .map((line, index) => `${address}:${index + 1}:${line}\n`)
        .join("");
      for (const source of ["memory://?query=CUPBOARD%20round", "memory://toys?query=ball"])
        expect((await domain.read(source)).text).toBe(complete);
      expect((await domain.read("memory://?query=absent")).text).toBe("");
      const all = (await domain.read("memory://*")).text;
      for (const name of ["_catalog", "ball", "kite"])
        expect(all).toContain(`memory://toys/${name}:1:---\n`);
      expect((await domain.read("memory://toys/*")).text).toBe(all);
      await expectMemoryCode(domain.read("memory://games/*"), "MEMORY_NOT_FOUND");
      await expectMemoryCode(domain.remove("memory://*"), "MEMORY_READ_ONLY");
    } finally {
      await dispose();
    }
  });

  it("shows the form of a record where a record without it fails", async () => {
    const { domain, dispose } = await memoryFixture();
    try {
      await expect(domain.write("memory://toys/ball", "no header")).rejects.toThrow(RECORD_FORM);
    } finally {
      await dispose();
    }
  });

  it("creates, edits, moves and deletes records with one commit each", async () => {
    const { repository, root, domain, commits, dispose } = await memoryFixture();
    try {
      const created = await domain.write("memory://toys/ball", record("Where the ball is."));
      expect(created.created).toBe(true);
      expect(created.commit).toBeTruthy();
      expect(commits()).toBe(2);
      expect(git(repository, "log", "-1", "--format=%B")).toMatch(
        /^Memory: Add toys\/ball\n\nPi-Session: s-1/u,
      );

      const { version } = await domain.read("memory://toys/ball");
      const edited = await domain.edit(
        "memory://toys/ball",
        record("Where the red ball is."),
        version ?? "",
      );
      expect(edited.commit).toBeTruthy();
      expect(git(repository, "log", "-1", "--format=%s").trim()).toBe("Memory: Update toys/ball");

      const moved = await domain.move("memory://toys/ball", "memory://toys/red-ball");
      expect(moved.from).toBe("memory://toys/ball");
      expect(git(repository, "show", "--name-status", "--format=", "HEAD").trim()).toBe(
        "R100\tmemory/toys/ball.md\tmemory/toys/red-ball.md",
      );

      const removed = await domain.remove("memory://toys/red-ball");
      expect(removed.commit).toBeTruthy();
      expect(commits()).toBe(5);
      expect(git(repository, "status", "--porcelain")).toBe("");
      await expect(readFile(path.join(root, "toys/red-ball.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await dispose();
    }
  });

  it("rejects invalid records, names and missing catalogs without writing", async () => {
    const { root, domain, commits, dispose } = await memoryFixture();
    try {
      const write = (address: string, text: string) => domain.write(address, text);
      await expectMemoryCode(
        write("memory://toys/ball", record().replace("date: 2026-01-02\n", "")),
        "MEMORY_DATE_INVALID",
      );
      await expectMemoryCode(
        write("memory://toys/ball", "no header"),
        "MEMORY_FRONT_MATTER_MISSING",
      );
      await expectMemoryCode(
        write("memory://toys/ball", record().replace("kind: fact", "kind: rumor")),
        "MEMORY_KIND_INVALID",
      );
      await expectMemoryCode(write("memory://toys/ball", record('""')), "MEMORY_SUMMARY_MISSING");
      await expectMemoryCode(
        write("memory://toys/ball", record('"Two\\nlines"')),
        "MEMORY_SUMMARY_NOT_ONE_LINE",
      );
      await expectMemoryCode(write("memory://garden/rose", record()), "MEMORY_CATALOG_MISSING");
      await domain.read("memory://toys/_catalog", { observe: true });
      await expectMemoryCode(
        write("memory://toys/_catalog", record()),
        "MEMORY_CATALOG_KIND_INVALID",
      );
      await expectMemoryCode(write("memory://Toys/ball", record()), "MEMORY_ADDRESS_INVALID");
      await expectMemoryCode(write("memory://toys", record()), "MEMORY_NOT_A_RECORD");
      await expectMemoryCode(write("memory://", record()), "MEMORY_NOT_A_RECORD");
      await expect(readFile(path.join(root, "toys/ball.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(commits()).toBe(1);

      await domain.write("memory://garden/_catalog", catalog("Plants in the garden."));
      await domain.write("memory://garden/rose", record("Which roses he planted."));
      expect(commits()).toBe(3);
    } finally {
      await dispose();
    }
  });

  it("refuses a catalog and a root record with one name", async () => {
    const { domain, dispose } = await memoryFixture();
    try {
      await domain.write("memory://loose", record("A root record."));
      await expectMemoryCode(
        domain.write("memory://loose/_catalog", catalog("Same name.")),
        "MEMORY_NAME_TAKEN",
      );
    } finally {
      await dispose();
    }
  });

  it("guards whole writes, conflicts, empty edits and catalog deletion", async () => {
    const { root, domain, commits, dispose } = await memoryFixture();
    try {
      await expectMemoryCode(
        domain.write("memory://toys/kite", record("Changed.")),
        "MEMORY_READ_FIRST",
      );
      const { version } = await domain.read("memory://toys/kite", { observe: true });
      await writeFile(path.join(root, "toys/kite.md"), record("Someone else."));
      await expectMemoryCode(
        domain.write("memory://toys/kite", record("Mine.")),
        "MEMORY_CONFLICT",
      );
      await expectMemoryCode(
        domain.edit("memory://toys/kite", record("Mine."), version ?? ""),
        "MEMORY_CONFLICT",
      );
      const current = await domain.read("memory://toys/kite", { observe: true });
      await expectMemoryCode(
        domain.edit("memory://toys/kite", "", current.version ?? ""),
        "MEMORY_EMPTY_RECORD",
      );
      await expectMemoryCode(domain.remove("memory://toys"), "MEMORY_CATALOG_NOT_EMPTY");
      await expectMemoryCode(domain.remove("memory://toys/_catalog"), "MEMORY_CATALOG_NOT_EMPTY");
      await expectMemoryCode(domain.remove("memory://"), "MEMORY_READ_ONLY");
      await expectMemoryCode(
        domain.move("memory://toys/kite", "memory://toys/_catalog"),
        "MEMORY_CATALOG_MOVE_UNSUPPORTED",
      );
      await domain.write("memory://toys/ball", record("Ball."));
      await expectMemoryCode(
        domain.move("memory://toys/kite", "memory://toys/ball"),
        "MEMORY_TARGET_EXISTS",
      );
      expect(commits()).toBe(2);

      await domain.remove("memory://toys/kite");
      await domain.remove("memory://toys/ball");
      await domain.remove("memory://toys");
      expect((await domain.read("memory://")).text).toMatch(/Catalogs:\n\nRead a catalog/u);
    } finally {
      await dispose();
    }
  });

  it("commits only its own record, and restores files when the commit fails", async () => {
    const { repository, root, domain, put, dispose } = await memoryFixture();
    try {
      await put("toys/draft.md", "left by a shell command");
      await writeFile(path.join(repository, "outside.txt"), "not memory");
      await domain.write("memory://toys/ball", record("Ball."));
      expect(
        git(repository, "show", "--name-only", "--format=", "HEAD").trim().split("\n"),
      ).toEqual(["memory/toys/ball.md"]);

      await writeFile(path.join(repository, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });
      await expectMemoryCode(
        domain.write("memory://toys/top", record("Top.")),
        "MEMORY_COMMIT_FAILED",
      );
      await expect(readFile(path.join(root, "toys/top.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(git(repository, "diff", "--cached", "--name-only")).not.toContain("top");
    } finally {
      await dispose();
    }
  });

  it("moves and deletes records that were never committed", async () => {
    const { repository, root, domain, put, commits, dispose } = await memoryFixture();
    try {
      await put("toys/top.md", record("Top."));
      await put("toys/yoyo.md", record("Yoyo."));
      await domain.move("memory://toys/top", "memory://toys/spinning-top");
      expect(git(repository, "show", "--name-status", "--format=", "HEAD").trim()).toBe(
        "A\tmemory/toys/spinning-top.md",
      );
      const removed = await domain.remove("memory://toys/yoyo");
      expect(removed.commit).toBeUndefined();
      expect(commits()).toBe(2);
      await expect(readFile(path.join(root, "toys/yoyo.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(git(repository, "status", "--porcelain")).toBe("");
    } finally {
      await dispose();
    }
  });

  it("searches records line by line under a scope", async () => {
    const { domain, dispose } = await memoryFixture();
    try {
      await domain.write("memory://toys/ball", record("Where the ball is."));
      const all = await domain.search("memory://", "cupboard");
      expect(all.matches.map(({ source, lineNumber }) => [source, lineNumber])).toEqual([
        ["memory://toys/ball", 8],
        ["memory://toys/kite", 8],
      ]);
      expect(
        (await domain.search("memory://toys/kite", "regex:blue \\w+")).matches[0]?.matchedText,
      ).toBe("blue kite");
      expect(
        (await domain.search("memory://toys", "CUPBOARD", { caseSensitive: true })).matches,
      ).toHaveLength(0);
      const limited = await domain.search("memory://", "cupboard", { limit: 1 });
      expect(limited.matches).toHaveLength(1);
      expect(limited.complete).toBe(false);
      await expectMemoryCode(domain.search("memory://", "regex:("), "MEMORY_SEARCH_INVALID");
    } finally {
      await dispose();
    }
  });

  it("works in a folder that is not in Git: files are saved and no commit is named", async () => {
    const { provider, root, dispose } = await plainStore();
    try {
      const domain = new MemoryDomain(provider);
      await domain.write("memory://toys/_catalog", catalog());
      const saved = await domain.write("memory://toys/kite", record());
      expect(saved.commit).toBeUndefined();
      expect(await readFile(path.join(root, "toys/kite.md"), "utf8")).toBe(record());
    } finally {
      await dispose();
    }
  });
});

describe("file-tool guard", () => {
  it("refuses file-tool access to the store with the record address", async () => {
    const { root, repository, dispose } = await memoryFixture();
    try {
      expect(fileAccessDenial(root, path.join(root, "toys/kite.md"))).toContain(
        "use memory://toys/kite with the same tool",
      );
      expect(fileAccessDenial(root, path.join(root, "toys"))).toContain("use memory://toys with");
      expect(fileAccessDenial(root, path.join(root, "toys/notes.txt"))).toContain(
        "use memory:// with",
      );
      expect(fileAccessDenial(root, root)).toContain("use memory:// with");
      expect(fileAccessDenial(root, "memory/toys/new.md", repository)).toContain(
        "use memory://toys/new with",
      );
      expect(fileAccessDenial(root, "memory/toys/new.md")).toBeUndefined();
      expect(fileAccessDenial(root, path.join(repository, "README.md"))).toBeUndefined();
      expect(fileAccessDenial(root, "README.md", repository)).toBeUndefined();
      expect(fileAccessDenial(root, "memory://toys/kite", repository)).toBeUndefined();
    } finally {
      await dispose();
    }
  });
});
