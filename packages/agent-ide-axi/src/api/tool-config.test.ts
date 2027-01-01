import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  parseFormattersConfig,
  configuredExecutableName,
  parseLintersConfig,
  resolveExternalToolProjectRoot,
  resolveToolConfigPaths,
  runConfiguredFormatter,
  runConfiguredProcess,
} from "./tool-config.ts";

const root = path.resolve(".agents", "tmp", "tool-config-tests");
const directories: string[] = [];
const typescriptRecipe = {
  id: "typescript-language-server",
  name: "typescript-language-server",
  kind: "lsp" as const,
  languages: ["typescript"],
  executables: ["typescript-language-server"],
  configFiles: ["tsconfig.json", "package.json"],
  lsp: {
    command: ["typescript-language-server"],
    rootMarkers: ["tsconfig.json", "package.json"],
    languageIds: { typescript: [".ts"] },
  },
  documentation: "https://example.test",
};

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("versioned tool config", () => {
  it.each([
    ["oxfmt", "oxfmt"],
    ["/project/node_modules/.bin/prettier", "prettier"],
    ["C:\\tools\\typescript-language-server.cmd", "typescript-language-server.cmd"],
  ])("labels the configured executable %s without arguments", (command, expected) => {
    expect(configuredExecutableName([command, "--private-argument"])).toBe(expected);
  });
  it("keeps the written edit when an in-place formatter fails after writing", async () => {
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "failed-format-"));
    directories.push(directory);
    const file = path.join(directory, "source.txt");
    await writeFile(file, "invalid but saved edit\n");
    const result = await runConfiguredFormatter(
      {
        extensions: [".txt"],
        output: "in-place",
        run: {
          command: [
            process.execPath,
            "-e",
            "require('node:fs').writeFileSync(process.argv[1], 'partial'); process.exit(2)",
            "{file}",
          ],
        },
      },
      { projectRoot: directory, filePath: file },
    );
    expect(result).toEqual({ ok: false, changed: true });
    expect(await readFile(file, "utf8")).toBe("partial");
  });

  it("cancels a running configured process", async () => {
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "cancel-process-"));
    directories.push(directory);
    const controller = new AbortController();
    const running = runConfiguredProcess(
      { command: [process.execPath, "-e", "setInterval(() => {}, 1000)"] },
      {
        projectRoot: directory,
        filePath: path.join(directory, "source.ts"),
        signal: controller.signal,
      },
    );
    const rejected = expect(running).rejects.toThrow("aborted");
    controller.abort();
    await rejected;
  });
  it.runIf(process.platform !== "win32").each(["cancelled", "timed out"])(
    "stops the processes a %s command started",
    async (ending) => {
      await mkdir(root, { recursive: true });
      const directory = await mkdtemp(path.join(root, "process-tree-"));
      directories.push(directory);
      const pidFile = path.join(directory, "grandchild.pid");
      // Like the rustup cargo proxy: the command starts the process that does the work.
      const command = [
        process.execPath,
        "-e",
        `const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);`,
      ];
      const controller = new AbortController();
      const running = runConfiguredProcess(
        ending === "timed out" ? { command, timeoutMs: 1000 } : { command },
        {
          projectRoot: directory,
          filePath: path.join(directory, "source.ts"),
          signal: controller.signal,
        },
      );
      const settled = running.then(
        (result) => result,
        (error: unknown) => error,
      );
      let grandchild = 0;
      while (!(grandchild > 0)) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        grandchild = await readFile(pidFile, "utf8").then(Number, () => 0);
      }
      if (ending === "cancelled") controller.abort();
      const result = await settled;
      if (ending === "timed out") expect(result).toMatchObject({ ok: false, timedOut: true });
      else expect(result).toBeInstanceOf(Error);
      const alive = () => {
        try {
          process.kill(grandchild, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let attempt = 0; attempt < 50 && alive(); attempt += 1)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(alive()).toBe(false);
    },
  );
  it("resolves global overrides below the configured Pi agent directory", () => {
    expect(
      resolveToolConfigPaths("/project", "linters", {
        environment: { PI_CODING_AGENT_DIR: "/agent" },
      }).global,
    ).toBe(path.join("/agent", "extensions", "pi-agent-ide", "linters.json"));
  });
  it("resolves the nearest external tooling root without using an unrelated directory", async () => {
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "external-root-"));
    directories.push(directory);
    const currentProject = path.join(directory, "current");
    const externalProject = path.join(directory, "external");
    const nestedProject = path.join(externalProject, "packages", "nested");
    const file = path.join(nestedProject, "src", "source.ts");
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(currentProject, { recursive: true });
    await writeFile(path.join(externalProject, "prettier.config.mjs"), "export default {};");
    await writeFile(path.join(nestedProject, "package.json"), JSON.stringify({ prettier: {} }));
    await writeFile(file, "export {};\n");

    const recipe = {
      id: "prettier",
      name: "prettier",
      kind: "formatter" as const,
      languages: ["typescript"],
      executables: ["prettier"],
      configFiles: ["prettier.config.mjs"],
      configSections: { "package.json": ["prettier"] },
      formatter: {
        extensions: [".ts"],
        run: { command: ["prettier"] },
        output: "stdout" as const,
      },
      documentation: "https://example.test",
    };

    await expect(
      resolveExternalToolProjectRoot(currentProject, file, "formatters", [recipe]),
    ).resolves.toBe(nestedProject);
    const unrelatedNested = path.join(externalProject, "packages", "python-marked");
    const typescriptFile = path.join(unrelatedNested, "source.ts");
    await mkdir(unrelatedNested, { recursive: true });
    await writeFile(path.join(unrelatedNested, "pyproject.toml"), "[tool.black]\n");
    await writeFile(typescriptFile, "export {};\n");
    const blackRecipe = {
      id: "black",
      name: "black",
      kind: "formatter" as const,
      languages: ["python"],
      executables: ["black"],
      configFiles: ["pyproject.toml"],
      formatter: {
        extensions: [".py"],
        run: { command: ["black"] },
        output: "in-place" as const,
      },
      documentation: "https://example.test",
    };
    await expect(
      resolveExternalToolProjectRoot(currentProject, typescriptFile, "formatters", [
        recipe,
        blackRecipe,
      ]),
    ).resolves.toBe(externalProject);
    await expect(
      resolveExternalToolProjectRoot(
        currentProject,
        path.join(currentProject, "source.ts"),
        "formatters",
        [recipe],
      ),
    ).resolves.toBe(path.resolve(currentProject));
    await expect(
      resolveExternalToolProjectRoot(
        currentProject,
        path.join(directory, "unrelated", "source.ts"),
        "formatters",
        [recipe],
      ),
    ).resolves.toBeUndefined();
  });

  it("treats an external project-local IDE config as a tooling root", async () => {
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "external-local-config-"));
    directories.push(directory);
    const currentProject = path.join(directory, "current");
    const externalProject = path.join(directory, "external");
    const file = path.join(externalProject, "src", "source.fixture");
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(currentProject, { recursive: true });
    await mkdir(path.join(externalProject, ".pi", "pi-agent-ide"), { recursive: true });
    await writeFile(path.join(externalProject, ".pi", "pi-agent-ide", "formatters.json"), "{}");

    await expect(
      resolveExternalToolProjectRoot(currentProject, file, "formatters", []),
    ).resolves.toBe(externalProject);
  });
  it("resolves the project of an external folder, whether it is its root or below it", async () => {
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "external-folder-"));
    directories.push(directory);
    const currentProject = path.join(directory, "current");
    const externalProject = path.join(directory, "external");
    const subfolder = path.join(externalProject, "src", "nested");
    await mkdir(subfolder, { recursive: true });
    await mkdir(currentProject, { recursive: true });
    await writeFile(path.join(externalProject, "tsconfig.json"), "{}");
    const resolve = (folder: string) =>
      resolveExternalToolProjectRoot(currentProject, folder, "lsp-servers", [typescriptRecipe]);

    await expect(resolve(externalProject)).resolves.toBe(externalProject);
    await expect(resolve(subfolder)).resolves.toBe(externalProject);
    await expect(resolve(path.relative(currentProject, externalProject))).resolves.toBe(
      externalProject,
    );
  });

  it("does not root an external folder without a project at the home folder or above its repository", async () => {
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "external-unrelated-"));
    directories.push(directory);
    const currentProject = path.join(directory, "current");
    const home = path.join(directory, "home");
    const plain = path.join(home, "notes");
    const holder = path.join(directory, "holder");
    const repository = path.join(holder, "repository");
    await mkdir(currentProject, { recursive: true });
    await mkdir(plain, { recursive: true });
    await mkdir(path.join(repository, ".git"), { recursive: true });
    await mkdir(path.join(repository, "docs"));
    await writeFile(path.join(home, "package.json"), "{}");
    await writeFile(path.join(holder, "package.json"), "{}");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const resolve = (folder: string) =>
      resolveExternalToolProjectRoot(currentProject, folder, "lsp-servers", [typescriptRecipe]);

    await expect(resolve(plain)).resolves.toBeUndefined();
    await expect(resolve(path.join(repository, "docs"))).resolves.toBeUndefined();
    await expect(resolve(repository)).resolves.toBeUndefined();
    // Named directly, the home folder is the project that was asked for.
    await expect(resolve(home)).resolves.toBe(home);
  });

  it("accepts optional linter enablement and rejects nonboolean values", () => {
    const clippy = {
      extensions: [".rs"],
      check: { command: ["cargo", "clippy"] },
      diagnostics: { format: "gcc" },
    };
    for (const enabled of [undefined, true, false]) {
      const config = { ...clippy, ...(enabled === undefined ? {} : { enabled }) };
      expect(
        parseLintersConfig({ version: 1, linters: { clippy: config } }).linters.clippy?.enabled,
      ).toBe(enabled);
    }
    for (const enabled of [null, "false", 0]) {
      expect(() =>
        parseLintersConfig({ version: 1, linters: { clippy: { ...clippy, enabled } } }),
      ).toThrow(TypeError);
    }
  });

  it("rejects unversioned and incomplete configs", () => {
    expect(() => parseFormattersConfig({ formatters: {} })).toThrow("version");
    expect(() =>
      parseLintersConfig({ version: 1, linters: { broken: { extensions: [".ts"] } } }),
    ).toThrow("check");
  });

  it("runs a project-local executable that is absent from the process PATH", async () => {
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "local-executable-"));
    directories.push(directory);
    const bin = path.join(directory, "node_modules", ".bin");
    const executable = path.join(bin, "fixture-linter");
    const file = path.join(directory, "source.ts");
    await mkdir(bin, { recursive: true });
    await writeFile(executable, "#!/bin/sh\nprintf project-local", "utf8");
    await chmod(executable, 0o755);
    await writeFile(file, "export {};\n", "utf8");

    const result = await runConfiguredProcess(
      { command: ["fixture-linter", "{file}"] },
      { projectRoot: directory, filePath: file, env: { PATH: "/usr/bin:/bin" } },
    );

    expect(result).toMatchObject({ ok: true, stdout: "project-local" });
  });

  it.runIf(process.platform === "win32")("runs npm command shims on Windows", async () => {
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "case-"));
    directories.push(directory);
    const file = path.join(directory, "source.txt");
    const shim = path.join(directory, "lint-shim.cmd");
    await writeFile(file, "source\n", "utf8");
    await writeFile(shim, "@echo off\r\necho %*\r\n", "utf8");

    const result = await runConfiguredProcess(
      { command: ["lint-shim", "{file}"] },
      {
        projectRoot: directory,
        filePath: file,
        env: { PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}` },
      },
    );

    expect(result.ok).toBe(true);
    expect(result.stdout.trim()).toBe(`"${file}"`);
  });

  it("runs direct argv with placeholders and stdout output", async () => {
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "case-"));
    directories.push(directory);
    const file = path.join(directory, "source.txt");
    const script = path.join(directory, "format.mjs");
    await writeFile(file, "before\n", "utf8");
    await writeFile(
      script,
      "import { readFile } from 'node:fs/promises'; process.stdout.write((await readFile(process.argv[2], 'utf8')).toUpperCase());\n",
      "utf8",
    );

    const result = await runConfiguredFormatter(
      {
        extensions: [".txt"],
        run: { command: [process.execPath, script, "{file}"] },
        output: "stdout",
      },
      { projectRoot: directory, filePath: file },
    );

    expect(result).toEqual({ ok: true, changed: true });
    expect(await readFile(file, "utf8")).toBe("BEFORE\n");
  });
});
