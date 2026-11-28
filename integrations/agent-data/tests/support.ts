import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect } from "vitest";
import { AgentDataError, type AgentDataErrorCode } from "#agent-data/errors.ts";

/** A temporary folder that the test removes. */
export async function temporaryFolder(
  prefix: string,
): Promise<{ folder: string; dispose: () => Promise<void> }> {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), `agent-data-${prefix}-`)));
  return { folder, dispose: () => rm(folder, { recursive: true, force: true }) };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

/** A Git repository with an identity, an initial commit and a `data` folder inside it. */
export async function gitRepository(
  prefix: string,
): Promise<{ repository: string; folder: string; dispose: () => Promise<void> }> {
  const { folder: repository, dispose } = await temporaryFolder(prefix);
  git(repository, "init", "--quiet");
  git(repository, "config", "user.name", "Test");
  git(repository, "config", "user.email", "test@example.com");
  git(repository, "commit", "--quiet", "--allow-empty", "-m", "Initial");
  const folder = path.join(repository, "data");
  await mkdir(folder);
  return { repository, folder, dispose };
}

export function commitCount(repository: string): number {
  return Number(git(repository, "rev-list", "--count", "HEAD").trim());
}

/** The files the last commit changed, as `status<TAB>path` lines. */
export function lastCommitFiles(repository: string): string[] {
  return git(repository, "show", "--name-status", "--no-renames", "--format=", "HEAD")
    .split("\n")
    .filter(Boolean)
    .sort();
}

/** Assert that a promise fails with the error code. */
export async function expectCode(
  promise: Promise<unknown>,
  code: AgentDataErrorCode,
): Promise<AgentDataError> {
  const error = await promise.then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(AgentDataError);
  expect((error as AgentDataError).code).toBe(code);
  return error as AgentDataError;
}
