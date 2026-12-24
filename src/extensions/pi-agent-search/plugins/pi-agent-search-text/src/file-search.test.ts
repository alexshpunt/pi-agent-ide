import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { SearchEnvironment, SearchRequest } from "pi-agent-search/api/search";
import { searchFiles } from "./file-search.ts";

test("file globs find an existing file below an ignored parent directory", async () => {
  const root = path.resolve(".agents/tmp/file-search");
  await mkdir(root, { recursive: true });
  const parent = await mkdtemp(path.join(root, "case-"));
  const cwd = path.join(parent, "results/workspace");
  try {
    await mkdir(path.join(parent, ".git"));
    await writeFile(path.join(parent, ".gitignore"), "results/\n");
    await mkdir(path.join(cwd, "cases"), { recursive: true });
    await writeFile(path.join(cwd, "cases/part-001.test.ts"), "legacy\u200bCheckout\n");

    await writeFile(path.join(cwd, ".ignore"), "cases/ignored.test.ts\n");
    await writeFile(path.join(cwd, "cases/ignored.test.ts"), "ignored\n");
    for (const query of ["cases/*.test.ts", "**/cases/*.test.ts", "*.test.ts"]) {
      const result = await searchFiles(query, { query, path: "." }, cwd);
      expect(result.files).toEqual(["cases/part-001.test.ts"]);
      expect(result.complete).toBe(true);
    }
    expect((await searchFiles("csprt", { query: "csprt", path: "." }, cwd)).files).toEqual([
      "cases/part-001.test.ts",
    ]);
    expect(
      (await searchFiles("*.test.ts", { query: "*.test.ts", path: ".", exclude: "part-*" }, cwd))
        .files,
    ).toEqual([]);
    expect(
      (
        await searchFiles(
          "./cases/part-???.{test,spec}.ts",
          { query: "pattern", path: ".", limit: 1 },
          cwd,
        )
      ).files,
    ).toEqual(["cases/part-001.test.ts"]);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("include and exclude globs keep comma-separated brace alternatives", async () => {
  const root = path.resolve(".agents/tmp/file-search");
  await mkdir(root, { recursive: true });
  const cwd = await mkdtemp(path.join(root, "braces-"));
  try {
    await mkdir(path.join(cwd, "stage"), { recursive: true });
    for (const file of ["CMakeLists.txt", "build.cmake", "api.h", "api.cpp"])
      await writeFile(path.join(cwd, "stage", file), "");
    const include = await searchFiles(
      "*",
      { query: "*", path: ".", include: "**/*.{cmake,txt,h}" },
      cwd,
    );
    expect(include.files.toSorted()).toEqual([
      "stage/CMakeLists.txt",
      "stage/api.h",
      "stage/build.cmake",
    ]);
    const exclude = await searchFiles(
      "*",
      { query: "*", path: ".", exclude: "*.{cmake,h}, *.txt" },
      cwd,
    );
    expect(exclude.files).toEqual(["stage/api.cpp"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a limited local search takes the first paths from a sorted directory walk", async () => {
  const root = path.resolve(".agents/tmp/file-search");
  await mkdir(root, { recursive: true });
  const cwd = await mkdtemp(path.join(root, "limit-"));
  try {
    const names = Array.from(
      { length: 40 },
      (_, index) => `file-${String(index).padStart(2, "0")}.ts`,
    );
    for (const name of names.toReversed()) await writeFile(path.join(cwd, name), "");
    await writeFile(path.join(cwd, "other.md"), "");
    const limited = await searchFiles("*.ts", { query: "*.ts", path: ".", limit: 5 }, cwd);
    expect(limited).toEqual({ files: names.slice(0, 5), complete: false });
    const exact = await searchFiles("*.ts", { query: "*.ts", path: ".", limit: 40 }, cwd);
    expect(exact).toEqual({ files: names, complete: false });
    const all = await searchFiles("*.ts", { query: "*.ts", path: ".", limit: 41 }, cwd);
    expect(all).toEqual({ files: names, complete: true });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

/** A session folder with a sibling tree outside it, and paths as the session folder sees them. */
async function treeBesideSession() {
  const temporary = path.resolve(".agents/tmp/file-search");
  await mkdir(temporary, { recursive: true });
  const top = await mkdtemp(path.join(temporary, "roots-"));
  onTestFinished(() => rm(top, { recursive: true, force: true }));
  const cwd = path.join(top, "session");
  await mkdir(path.join(top, ".git"));
  for (const file of ["session/src/own.ts", "tree/src/a.ts", "tree/src/deep/b.ts"]) {
    await mkdir(path.dirname(path.join(top, file)), { recursive: true });
    await writeFile(path.join(top, file), "");
  }
  await mkdir(path.join(top, "tree/.git"));
  await writeFile(path.join(top, "tree/.git/config"), "");
  const tree = path.relative(cwd, path.join(top, "tree"));
  return {
    top,
    cwd,
    tree,
    a: path.join(tree, "src/a.ts"),
    b: path.join(tree, "src/deep/b.ts"),
    own: path.join("src", "own.ts"),
    files: async (pattern: string, scope: Omit<SearchRequest, "query">) =>
      (await searchFiles(pattern, { query: pattern, ...scope }, cwd)).files,
  };
}

test("patterns and globs match local paths relative to path, not to the session folder", async () => {
  const { top, tree, a, b, own, files } = await treeBesideSession();

  expect(await files("src/*.ts", { path: tree })).toEqual([a]);
  expect(await files("**/b.ts", { path: path.join(top, "tree") })).toEqual([b]);
  // A parent of the session folder covers its siblings too.
  expect(await files("**/src/*.ts", { path: top })).toEqual([own, a]);
  expect(await files("*", { path: tree, include: "src/*.ts" })).toEqual([a]);
  expect(await files("*", { path: tree, include: "/src/**/*.ts" })).toEqual([a, b]);
  expect(await files("*", { path: tree, exclude: "src/deep/**" })).toEqual([a]);
  // Text patterns match the path below the root, not the folder names above it.
  expect(await files("tree", { path: tree })).toEqual([]);
  expect(await files("sdb", { path: tree })).toEqual([b]);
  expect(await files("src/*.ts", { path: "src" })).toEqual([]);
  expect(await files("*.ts", { path: "src" })).toEqual([own]);
  // Each search starts Git and ripgrep, so a busy machine needs more than the default 5 s.
}, 30_000);

test("each listed, file, missing or linked root is matched below itself", async () => {
  const { top, cwd, tree, a, b, own, files } = await treeBesideSession();

  // A file under two roots is listed once when it matches relative to either of them.
  const nested = [tree, path.join(tree, "src")];
  expect(await files("deep/*.ts", { paths: nested })).toEqual([b]);
  // A file root is matched by its name.
  expect(await files("*.ts", { path: a })).toEqual([a]);
  expect(await files("src/*.ts", { path: a })).toEqual([]);
  // A missing root does not hide the others.
  const paths = [path.join(top, "none/gone"), "src"];
  expect(await searchFiles("*.ts", { query: "*.ts", paths }, cwd)).toMatchObject({
    files: [own],
    unreadable: { count: 1 },
  });

  await symlink(path.join(top, "tree"), path.join(top, "link"), "junction");
  const link = path.relative(cwd, path.join(top, "link"));
  expect(await files("src/*.ts", { path: link })).toEqual([path.join(link, "src/a.ts")]);

  // An internal caller can keep globs relative to its project while it narrows the walk.
  const narrowed = await searchFiles(
    "",
    { query: "", path: "tree/src", include: "tree/src/deep/**" },
    top,
    undefined,
    undefined,
    top,
  );
  expect(narrowed.files).toEqual([path.join("tree", "src/deep/b.ts")]);
}, 30_000);

// Root enters every folder, and Windows has no folder permission bits.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a root the user cannot enter is reported unreadable and does not hide the others",
  async () => {
    const { top, cwd, own } = await treeBesideSession();
    const closed = path.join(top, "closed");
    await mkdir(closed, { mode: 0o000 });

    const paths = [closed, "src"];
    expect(await searchFiles("*.ts", { query: "*.ts", paths }, cwd)).toMatchObject({
      files: [own],
      unreadable: { count: 1 },
    });
  },
  30_000,
);

test("file search cancels the current stream and skips later roots at the distinct match limit", async () => {
  const walked: string[] = [];
  let streamStopped = false;
  const environment: SearchEnvironment = {
    resolve: path.posix.resolve,
    dirname: path.posix.dirname,
    basename: path.posix.basename,
    isDirectory: async () => true,
    readText: async () => "",
    async runLines(args, cwd, onLine, signal) {
      walked.push(cwd);
      expect(args).toEqual(expect.arrayContaining(["--sort", "path", "--line-buffered"]));
      for (const file of ["a.ts", "a.ts", "b.ts", "c.ts"]) {
        onLine(file);
        if (signal?.aborted) {
          streamStopped = true;
          signal.throwIfAborted();
        }
      }
      return { code: 0, stderr: "" };
    },
  };
  const result = await searchFiles(
    "*.ts",
    { query: "*.ts", paths: ["/work/b", "/work/a"], limit: 2 },
    "/work",
    undefined,
    environment,
  );
  expect(result).toEqual({ files: ["/work/a/a.ts", "/work/a/b.ts"], complete: false });
  expect(walked).toEqual(["/work/a"]);
  expect(streamStopped).toBe(true);
});
