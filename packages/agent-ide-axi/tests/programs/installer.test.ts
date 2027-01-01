import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type PlatformLock,
  type Program,
  PROGRAMS,
  type ProgramId,
} from "#src/programs/catalog.ts";
import {
  commandFolder,
  installPrograms,
  isInstalled,
  programFolder,
} from "#src/programs/installer.ts";

const JQ = "#!/bin/sh\necho jq works\n";
/** Creates the programs that the package list names, as micromamba does. */
const MICROMAMBA = `#!/bin/sh
prefix=$3; list=$5
grep -q "^@EXPLICIT$" "$list" || exit 1
grep -q broken "$list" && { echo "no such package" >&2; exit 1; }
mkdir -p "$prefix/bin"
for name in pdftotext pdftoppm pdfinfo helper; do
  printf '#!/bin/sh\\necho %s works\\n' $name > "$prefix/bin/$name"; chmod +x "$prefix/bin/$name"
done
`;

let root: string;
let server: Server;
let address: string;
let requests: string[];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ide-programs-"));
  requests = [];
  const files: Record<string, string> = { "/jq": JQ, "/micromamba": MICROMAMBA };
  server = createServer((request, response) => {
    requests.push(request.url ?? "");
    const content = files[request.url ?? ""];
    response.statusCode = content === undefined ? 404 : 200;
    response.end(content);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.close();
  await rm(root, { recursive: true, force: true });
});

function file(name: string, content: string) {
  return {
    url: `${address}/${name}`,
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}

function platform(changes: Partial<PlatformLock["programs"]> = {}): PlatformLock {
  const packages = { packages: ["linux-64/poppler.conda#sha256:0"] };
  return {
    micromamba: file("micromamba", MICROMAMBA),
    programs: {
      jq: { files: { jq: file("jq", JQ) } },
      ffmpeg: packages,
      pdf: packages,
      python: packages,
      ...changes,
    },
  };
}

function program(id: ProgramId): Program {
  const found = PROGRAMS.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`No program ${id}`);
  return found;
}

async function output(lock: PlatformLock, id: ProgramId, command: string): Promise<string> {
  const folder = programFolder(root, program(id), lock.programs[id]);
  const commands = commandFolder(folder, program(id), lock.programs[id]);
  return (await promisify(execFile)(path.join(commands, command))).stdout.trim();
}

describe.skipIf(process.platform === "win32")("installPrograms", () => {
  it("installs a file and packages, and a second run downloads nothing", async () => {
    const lock = platform();
    const programs = [program("jq"), program("pdf")];

    expect(await installPrograms({ root, lock, programs })).toEqual({
      installed: programs,
      failed: [],
    });
    expect(await output(lock, "jq", "jq")).toBe("jq works");
    expect(await output(lock, "pdf", "pdftoppm")).toBe("pdftoppm works");
    const folder = programFolder(root, program("pdf"), lock.programs.pdf);
    expect((await readdir(path.join(folder, "commands"))).toSorted()).toEqual([
      "pdfinfo",
      "pdftoppm",
      "pdftotext",
    ]);

    const before = requests.length;
    expect(await installPrograms({ root, lock, programs })).toEqual({ installed: [], failed: [] });
    expect(requests).toHaveLength(before);
    expect((await readdir(root)).filter((name) => name.startsWith("."))).toEqual([]);
  });

  it("refuses a file with a wrong checksum and installs the other programs", async () => {
    const lock = platform({ jq: { files: { jq: { url: `${address}/jq`, sha256: "0" } } } });

    const result = await installPrograms({
      root,
      lock,
      programs: [program("jq"), program("pdf")],
    });

    expect(result?.installed.map(({ id }) => id)).toEqual(["pdf"]);
    expect(result?.failed.map(({ program: { id } }) => id)).toEqual(["jq"]);
    expect(await isInstalled(programFolder(root, program("jq"), lock.programs.jq))).toBe(false);
  });

  it("gives the reason of the package installer", async () => {
    const lock = platform({ pdf: { packages: ["linux-64/broken.conda#sha256:0"] } });

    const result = await installPrograms({ root, lock, programs: [program("pdf")] });

    expect(result?.failed.map(({ reason }) => reason)).toEqual(["no such package"]);
  });

  it("leaves the work to another process, but not to a dead one", async () => {
    const lock = platform();
    const held = path.join(root, ".lock");
    await mkdir(held);

    expect(await installPrograms({ root, lock, programs: [program("jq")] })).toBeUndefined();

    const old = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(held, old, old);
    const result = await installPrograms({ root, lock, programs: [program("jq")] });
    expect(result?.installed.map(({ id }) => id)).toEqual(["jq"]);
  });

  it("removes a version that nobody used for a long time", async () => {
    const month = 31 * 24 * 60 * 60 * 1000;
    for (const [name, age] of [
      ["jq-old", month],
      ["jq-other", 0],
    ] as const) {
      await mkdir(path.join(root, name));
      const marker = path.join(root, name, ".complete");
      await writeFile(marker, "");
      const used = new Date(Date.now() - age);
      await utimes(marker, used, used);
    }

    await installPrograms({ root, lock: platform(), programs: [program("jq")] });

    const left = await readdir(root);
    expect(left).toContain("jq-other");
    expect(left).not.toContain("jq-old");
  });
});
