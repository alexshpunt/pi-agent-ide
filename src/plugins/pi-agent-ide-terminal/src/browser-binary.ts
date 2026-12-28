import { createRequire } from "node:module";
import path from "node:path";

let bundled: { readonly path: string | undefined } | undefined;

/**
 * The agent-browser executable that ships with this package, or undefined when the platform package
 * is missing. Its own launcher needs an install script or a first start to link the executable.
 */
export function bundledBrowserPath(): string | undefined {
  bundled ??= { path: findExecutable() };
  return bundled.path;
}

function findExecutable(): string | undefined {
  const { platform, arch } = process;
  const builds = { linux: ["-gnu", "-musl"], win32: ["-msvc"], darwin: [""] }[platform as string];
  try {
    const launcher = createRequire(import.meta.url).resolve("agent-browser/package.json");
    const require = createRequire(launcher);
    for (const build of builds ?? [])
      try {
        const manifest = require.resolve(
          `@agent-browser/cli-${platform}-${arch}${build}/package.json`,
        );
        const name = platform === "win32" ? "agent-browser.exe" : "agent-browser";
        return path.join(path.dirname(manifest), "bin", name);
      } catch {
        // The package manager installs only the build for this system.
      }
  } catch {
    // Without the package, Bash uses the PATH as it is.
  }
  return undefined;
}
