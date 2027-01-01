import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

/** A source workspace package and the copies shipped in one release tree. */
export interface RuntimePackage {
  readonly source: string;
  readonly targets: readonly string[];
}

type Manifest = Record<string, unknown>;
interface Entry {
  readonly source: string;
  readonly name: string;
}
interface Redirect {
  readonly directory: string;
  readonly entry: Entry;
}

/**
 * Name of the compiled file of a source entrypoint, derived from its path alone. A Pi process that
 * was running during an update still has the old `exports` map, so a target it remembers must keep
 * holding the same module: adding an entrypoint must not rename the others.
 */
export function releaseEntryName(repositoryRoot: string, source: string): string {
  const relative = path.relative(repositoryRoot, source).split(path.sep).join("/");
  const file = path.basename(source, path.extname(source));
  const readable = file === "index" ? path.basename(path.dirname(source)) : file;
  return `${readable}-${createHash("sha256").update(relative).digest("hex").slice(0, 10)}`;
}

/**
 * Compiles all public entrypoints together so tools and external plugins share state.
 * Source files remain available for TypeScript consumers and module-relative resources.
 */
export async function buildReleaseRuntime(
  repositoryRoot: string,
  targetRoot: string,
  packages: readonly RuntimePackage[],
): Promise<void> {
  const entries = new Map<string, Entry>();
  const redirects: Redirect[] = [];
  const manifests: { directory: string; manifest: Manifest }[] = [];
  const internalNames = new Set(packages.map(({ source }) => String(readManifest(source).name)));
  internalNames.add(String(readManifest(repositoryRoot).name));

  const entryFor = (source: string): Entry => {
    const absolute = path.resolve(source);
    let entry = entries.get(absolute);
    if (entry === undefined) {
      entry = {
        source: absolute,
        name:
          absolute === path.join(repositoryRoot, "src/pi-agent-ide.ts")
            ? "pi-agent-ide"
            : releaseEntryName(repositoryRoot, absolute),
      };
      entries.set(absolute, entry);
    }
    return entry;
  };

  const prepare = (source: string, directory: string): void => {
    const manifest = readManifest(directory);
    const redirect = (target: string): string => {
      const entry = entryFor(path.resolve(source, target));
      if (directory === targetRoot) return `./dist/${entry.name}.js`;
      redirects.push({ directory, entry });
      return `./runtime/${entry.name}.js`;
    };
    const exports = manifest.exports as Record<string, unknown> | undefined;
    if (exports !== undefined) {
      manifest.exports = Object.fromEntries(
        Object.entries(exports).map(([name, value]) => {
          if (typeof value === "string") {
            return [name, { types: value, default: redirect(value) }];
          }
          const conditions = value as Record<string, string>;
          if (typeof conditions.default !== "string") {
            throw new Error(`Missing default export for ${String(manifest.name)}:${name}`);
          }
          return [name, { ...conditions, default: redirect(conditions.default) }];
        }),
      );
    }
    const pi = manifest.pi as { extensions?: string[] } | undefined;
    if (pi?.extensions !== undefined) {
      manifest.pi = { ...pi, extensions: pi.extensions.map(redirect) };
    }
    if (directory === targetRoot) {
      manifest.files = [...new Set([...(manifest.files as string[]), "dist"])];
    }
    manifests.push({ directory, manifest });
  };

  prepare(repositoryRoot, targetRoot);
  for (const owner of packages) {
    for (const directory of owner.targets) {
      if (existsSync(path.join(directory, "package.json"))) prepare(owner.source, directory);
    }
  }

  // The release tree has no `packages` folder: such a package ships only in node_modules.
  const shippedPath = (source: string): string => {
    const inTree = path.join(targetRoot, path.relative(repositoryRoot, source));
    if (existsSync(inTree)) return inTree;
    for (const owner of packages) {
      if (!source.startsWith(owner.source + path.sep)) continue;
      const relative = path.relative(owner.source, source);
      const shipped = owner.targets
        .map((target) => path.join(target, relative))
        .find((candidate) => existsSync(candidate));
      if (shipped !== undefined) return shipped;
    }
    throw new Error(`The release does not contain ${path.relative(repositoryRoot, source)}`);
  };

  const outputDirectory = path.join(targetRoot, "dist");
  const result = await build({
    absWorkingDir: repositoryRoot,
    entryPoints: Object.fromEntries(
      [...entries.values()].map((entry) => [entry.name, entry.source]),
    ),
    outdir: outputDirectory,
    chunkNames: "chunk-[hash]",
    bundle: true,
    splitting: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    keepNames: true,
    metafile: true,
    plugins: [
      {
        name: "release-runtime",
        setup(builder) {
          builder.onResolve({ filter: /^[^./#]/ }, ({ path: specifier }) => {
            if (path.isAbsolute(specifier)) return undefined;
            const name = specifier.startsWith("@")
              ? specifier.split("/").slice(0, 2).join("/")
              : specifier.split("/")[0];
            return internalNames.has(name ?? "") ? undefined : { path: specifier, external: true };
          });
          // These modules export the source text of functions that run elsewhere, such as in the
          // Codemode sandbox. A compiled function calls esbuild helpers that do not exist there.
          builder.onLoad({ filter: /\.build-time\.ts$/ }, async ({ path: source }) => {
            const values = (await import(pathToFileURL(source).href)) as Record<string, unknown>;
            return {
              contents: Object.entries(values)
                .map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};`)
                .join("\n"),
              loader: "ts",
            };
          });
          builder.onLoad({ filter: /\.ts$/ }, ({ path: source }) => {
            const contents = readFileSync(source, "utf8");
            if (!contents.includes("import.meta.url")) return undefined;
            // Every output lives directly in dist. Keep module-relative config and
            // createRequire anchored to the shipped source, not an arbitrary chunk.
            const shippedSource = shippedPath(source);
            const relative = path
              .relative(outputDirectory, shippedSource)
              .split(path.sep)
              .join("/");
            return {
              contents: contents.replaceAll(
                "import.meta.url",
                `new URL(${JSON.stringify(relative)}, import.meta.url).href`,
              ),
              loader: "ts",
            };
          });
        },
      },
    ],
  });

  // Compiled files must go through Pi's extension loader. jiti imports a `.js` file of a
  // `"type": "module"` package natively, and Node then resolves `@earendil-works/*` and `typebox`
  // from the importing plugin's own node_modules, such as a checkout with development copies, so
  // a second copy of Pi's packages loads. Without a module type, jiti transforms these files and
  // gives them the running Pi's modules; Node still detects their ESM syntax when it loads them.
  const untyped = new Set([outputDirectory]);
  for (const { directory, entry } of redirects) {
    untyped.add(path.join(directory, "runtime"));
    const wrapper = path.join(directory, "runtime", `${entry.name}.js`);
    const output = path.join(outputDirectory, `${entry.name}.js`);
    const specifier = path.relative(path.dirname(wrapper), output).split(path.sep).join("/");
    const metadata =
      result.metafile.outputs[path.relative(repositoryRoot, output).split(path.sep).join("/")];
    if (metadata === undefined) throw new Error(`Missing compiled entry ${entry.name}`);
    const source = JSON.stringify(specifier.startsWith(".") ? specifier : `./${specifier}`);
    mkdirSync(path.dirname(wrapper), { recursive: true });
    writeFileSync(
      wrapper,
      `export * from ${source};\n${metadata.exports.includes("default") ? `export { default } from ${source};\n` : ""}`,
    );
  }
  for (const directory of untyped) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "package.json"), "{}\n");
  }
  for (const { directory, manifest } of manifests) {
    writeFileSync(path.join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
}

function readManifest(directory: string): Manifest {
  return JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as Manifest;
}
