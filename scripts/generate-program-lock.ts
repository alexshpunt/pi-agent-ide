#!/usr/bin/env node

/**
 * Writes the versions and checksums of the programs that the IDE installs for the agent. Run it to
 * move to new versions: `node --experimental-strip-types scripts/generate-program-lock.ts`. It
 * needs `micromamba` in `PATH`, or its path in `MICROMAMBA`.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { findRepositoryRoot } from "#scripts/repository-root.ts";
import type { LockedFile, PlatformLock, ProgramLock } from "agent-ide-axi/programs/catalog";

const JQ = "jqlang/jq/releases/tags/jq-1.8.2";
const MICROMAMBA = "mamba-org/micromamba-releases/releases/tags/2.10.0-1";
const FFMPEG = ["ffmpeg"];
const PDF = ["poppler"];
const PYTHON = ["python=3.13", "pillow"];

/** The names of one platform in Conda, jq and micromamba. */
const PLATFORMS = {
  "linux-x64": ["linux-64", "linux-amd64", "linux-64"],
  "linux-arm64": ["linux-aarch64", "linux-arm64", "linux-aarch64"],
  "darwin-x64": ["osx-64", "macos-amd64", "osx-64"],
  "darwin-arm64": ["osx-arm64", "macos-arm64", "osx-arm64"],
  "win32-x64": ["win-64", "win64.exe", "win-64.exe"],
} as const;

interface Release {
  readonly assets: readonly {
    readonly name: string;
    readonly browser_download_url: string;
    readonly digest: string | null;
  }[];
}

async function release(address: string): Promise<(asset: string) => LockedFile> {
  const response = await fetch(`https://api.github.com/repos/${address}`);
  if (!response.ok) throw new Error(`${address}: HTTP ${response.status}`);
  const { assets } = (await response.json()) as Release;
  return (name) => {
    const asset = assets.find((candidate) => candidate.name === name);
    if (!asset?.digest?.startsWith("sha256:"))
      throw new Error(`${address} has no ${name} with a checksum`);
    return { url: asset.browser_download_url, sha256: asset.digest.slice("sha256:".length) };
  };
}

interface Solution {
  readonly actions: {
    readonly LINK: readonly { readonly url: string; readonly sha256: string }[];
  };
}

function packages(platform: string, specs: readonly string[]): string[] {
  const output = execFileSync(
    process.env.MICROMAMBA ?? "micromamba",
    ["create", "--name", "lock", "--dry-run", "--json", "--no-rc", "--override-channels"].concat(
      ["--channel", "conda-forge", "--platform", platform],
      specs,
    ),
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CONDA_OVERRIDE_GLIBC: "2.28", CONDA_OVERRIDE_OSX: "12.0" },
    },
  );
  const channel = "https://conda.anaconda.org/conda-forge/";
  return (JSON.parse(output) as Solution).actions.LINK.map(({ url, sha256 }) => {
    if (!url.startsWith(channel)) throw new Error(`Unexpected package source: ${url}`);
    return `${url.slice(channel.length)}#sha256:${sha256}`;
  });
}

const [jq, micromamba] = await Promise.all([release(JQ), release(MICROMAMBA)]);
const lock: Record<string, PlatformLock> = {};
for (const [platform, [conda, jqName, micromambaName]] of Object.entries(PLATFORMS)) {
  lock[platform] = {
    micromamba: micromamba(`micromamba-${micromambaName}`),
    programs: {
      jq: { files: { jq: jq(`jq-${jqName}`) } },
      ffmpeg: { packages: packages(conda, FFMPEG) },
      pdf: { packages: packages(conda, PDF) },
      python: { packages: packages(conda, PYTHON) },
    },
  };
}
const target = path.join(
  findRepositoryRoot(import.meta.url),
  "packages/agent-ide-axi/src/programs/programs.lock.json",
);
writeFileSync(target, `${JSON.stringify(lock satisfies ProgramLock, undefined, 2)}\n`);
