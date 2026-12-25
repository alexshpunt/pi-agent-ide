import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  failedOnStaleManifest,
  staleSubpaths,
  warnWhenPackageChanged,
  type ResolveSpecifier,
} from "./stale-package.ts";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "ide-stale-"));
  mkdirSync(path.join(root, "dist"));
  for (const file of ["read.js", "search.js"]) writeFileSync(path.join(root, "dist", file), "");
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "pi-agent-ide",
      exports: {
        "./api/read": { types: "./read.ts", default: "./dist/read.js" },
        "./api/search": "./dist/search.js",
      },
    }),
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A process that resolves each specifier to the given file of the package, or fails on it. */
function resolver(files: Record<string, string>): ResolveSpecifier {
  return (specifier) => {
    const file = files[specifier];
    if (file === undefined) throw new Error("not exported");
    return pathToFileURL(path.join(root, file)).href;
  };
}
const installed = {
  "pi-agent-ide/api/read": "dist/read.js",
  "pi-agent-ide/api/search": "dist/search.js",
};

describe("staleSubpaths", () => {
  test("is empty when the process resolves the installed files", () => {
    expect(staleSubpaths(root, resolver(installed))).toEqual([]);
  });

  test("names a subpath that fails, leads elsewhere or leads to a removed file", () => {
    expect(staleSubpaths(root, resolver({ "pi-agent-ide/api/read": "dist/search.js" }))).toEqual([
      "./api/read",
      "./api/search",
    ]);
    rmSync(path.join(root, "dist/read.js"));
    expect(staleSubpaths(root, resolver(installed))).toEqual(["./api/read"]);
  });
});

describe("warnWhenPackageChanged", () => {
  function session(files: Record<string, string>) {
    const handlers: ((event: { reason: string }, context: unknown) => void)[] = [];
    const notify = vi.fn();
    const resolve = vi.fn(resolver(files));
    warnWhenPackageChanged(
      {
        on: (_name: string, handler: (event: { reason: string }, context: unknown) => void) =>
          handlers.push(handler),
      } as unknown as ExtensionAPI,
      resolve,
      root,
    );
    const start = (reason: string) => {
      for (const handler of handlers) handler({ reason }, { ui: { notify } });
    };
    return { start, notify, resolve };
  }

  test("does not resolve anything when the process starts", () => {
    const { start, notify, resolve } = session({});
    start("startup");
    expect(resolve).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  test("warns once when a reload finds stale imports", () => {
    const { start, notify } = session({});
    start("reload");
    start("reload");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[1]).toBe("warning");
  });

  test("stays quiet after a reload without changes", () => {
    const { start, notify } = session(installed);
    start("reload");
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("failedOnStaleManifest", () => {
  const notExported = (subpath: string) =>
    Object.assign(
      new Error(
        `Package subpath '${subpath}' is not defined by "exports" in ${path.join(root, "package.json")} imported from /elsewhere/module.ts`,
      ),
      { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
    );

  test("is true only when the manifest on disk defines the subpath", () => {
    expect(failedOnStaleManifest(notExported("./api/read"))).toBe(true);
    expect(failedOnStaleManifest(notExported("./api/missing"))).toBe(false);
    expect(failedOnStaleManifest(new Error("something else"))).toBe(false);
  });
});
