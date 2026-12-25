import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { LocalMemoryProvider, LocalStore } from "#agent-data/local/index.ts";
import { MemoryDomain } from "#agent-data/memory/domain.ts";
import { git, gitRepository, temporaryFolder } from "#agent-data-tests/support.ts";

export const record = (summary = "Where the blue kite is stored."): string =>
  `---\nkind: fact\nsummary: ${summary}\ndate: 2026-01-02\nsource_session: demo-session\n---\n\n"It is in the cupboard."\n`;

export const catalog = (summary = "Toys and where they are."): string =>
  `---\nkind: catalog\nsummary: ${summary}\n---\n`;

/** The record text with tags, a quoted summary and a body that only the body search finds. */
export const quoted = (summary: string): string =>
  `---\nkind: fact\nsummary: "${summary}"\ndate: 2026-01-02\nsource_session: demo-session\ntags: [toys]\n---\n\nPRIVATE QUOTE that is only in the body.\n`;

/** A Git repository whose `memory/` folder holds a `toys` catalog with one record, seeded in one commit. */
export async function memoryFixture(): Promise<{
  repository: string;
  root: string;
  domain: MemoryDomain;
  provider: LocalMemoryProvider;
  put: (file: string, text: string) => Promise<void>;
  commits: () => number;
  dispose: () => Promise<void>;
}> {
  const { repository, dispose } = await gitRepository("memory");
  const root = path.join(repository, "memory");
  const put = async (file: string, text: string): Promise<void> => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  };
  await put("toys/_catalog.md", catalog());
  await put("toys/kite.md", record());
  git(repository, "add", "-A");
  git(repository, "commit", "--quiet", "-m", "Seed");
  const provider = new LocalMemoryProvider(
    new LocalStore({ folder: repository, session: () => "s-1" }),
  );
  return {
    repository,
    root,
    domain: new MemoryDomain(provider),
    provider,
    put,
    // The repository helper makes an initial commit; the count is of the seed and later commits.
    commits: () => Number(git(repository, "rev-list", "--count", "HEAD").trim()) - 1,
    dispose,
  };
}

/** A plain folder of memory files (no Git) with a provider that sits on it. */
export async function plainStore(): Promise<{
  root: string;
  provider: LocalMemoryProvider;
  put: (file: string, text: string) => Promise<void>;
  dispose: () => Promise<void>;
}> {
  const { folder: root, dispose } = await temporaryFolder("memory-plain");
  const put = async (file: string, text: string): Promise<void> => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  };
  return {
    root,
    provider: new LocalMemoryProvider(new LocalStore({ folder: root }), { prefix: "" }),
    put,
    dispose,
  };
}
