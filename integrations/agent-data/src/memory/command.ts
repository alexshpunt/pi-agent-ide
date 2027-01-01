import { readFile } from "node:fs/promises";
import path from "node:path";
import { text as readStream } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { MemoryError, SCHEME, isMemorySource } from "./address.ts";
import { MemoryDomain, type MemoryMatch } from "./domain.ts";
import { type OpenedMemory, openMemory } from "./open.ts";

const HELP = `The memory of the user: Markdown records in catalogs. Each change can be undone in Git or in Circus.

  memory-axi                        the catalogs and the form of a record
  memory-axi read ADDRESS...        a record, or the list of a catalog
  memory-axi search "words"         the records that contain all the words
  memory-axi write ADDRESS [FILE]   save a new record from a file or from the standard input
  memory-axi mv ADDRESS ADDRESS     rename a record or move it to another catalog
  memory-axi rm ADDRESS...          delete records or empty catalogs

  --catalog NAME   search only in this catalog
  --limit N        number of records in a search (20)
  --replace        let write replace a record that exists

An address is memory://<catalog>/<name>, also without memory://.
The store is the one of the project that holds the current folder.
`;

/** The arguments are wrong; the program then ends with 2 instead of 1. */
export class UsageError extends Error {}

const optionsOf = (args: readonly string[]) => {
  try {
    return parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        catalog: { type: "string" },
        limit: { type: "string" },
        replace: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
};

const addressIn = (value: string): string => (isMemorySource(value) ? value : SCHEME + value);

function matchText({ address, summary, lines }: MemoryMatch): string {
  return [`${address} · ${summary}`, ...lines.map(({ number, text }) => `  ${number}: ${text}`)]
    .map((line) => `${line}\n`)
    .join("");
}

function searchText(matches: readonly MemoryMatch[], limit: number): string {
  if (matches.length === 0) return "No record contains all these words.\n";
  const rest = matches.length - limit;
  return (
    matches.slice(0, limit).map(matchText).join("\n") +
    (rest > 0 ? `\n${rest} more. Use more words, --catalog or --limit.\n` : "")
  );
}

async function write(domain: MemoryDomain, address: string, text: string, replace: boolean) {
  if (replace) {
    try {
      await domain.read(address, { observe: true });
    } catch (error) {
      if (!(error instanceof MemoryError && error.code === "MEMORY_NOT_FOUND")) throw error;
    }
  }
  try {
    return await domain.write(address, text);
  } catch (error) {
    if (error instanceof MemoryError && error.code === "MEMORY_READ_FIRST")
      throw new Error(`${error.source} exists. Read it, then use --replace.`, { cause: error });
    throw error;
  }
}

/** The memory of the project that holds the folder; a shell is often in a folder below the project. */
async function memoryOf(folder: string): Promise<OpenedMemory> {
  const memory = await openMemory(folder);
  const parent = path.dirname(folder);
  return memory.kind === "none" && parent !== folder ? memoryOf(parent) : memory;
}

/** Runs `memory-axi` and returns its output. */
export async function runMemoryCommand(
  args: readonly string[],
  { cwd, stdin }: { readonly cwd: string; readonly stdin: NodeJS.ReadableStream },
): Promise<string> {
  const { values, positionals } = optionsOf(args);
  if (values.help) return HELP;
  const command = positionals.at(0);
  const operands = positionals.slice(1);
  const limit = Number(values.limit ?? 20);
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError("--limit must be 1 or more.");
  const expect = (usage: string, least: number, most = Infinity): void => {
    if (operands.length < least || operands.length > most) throw new UsageError(`Use ${usage}`);
  };

  const open = async (): Promise<MemoryDomain> => {
    const memory = await memoryOf(cwd);
    if (memory.kind === "ready") return new MemoryDomain(memory.provider);
    throw new Error(
      memory.kind === "unavailable"
        ? `The memory is not available: ${memory.detail}.`
        : `${cwd} has no memory. A project gets it with "memory": "circus" or "local" in pi-agent-data.json.`,
    );
  };

  switch (command) {
    case undefined: {
      return (await (await open()).read(SCHEME)).text;
    }
    case "read": {
      expect("memory-axi read ADDRESS...", 1);
      const domain = await open();
      let output = "";
      for (const address of operands) {
        const { text } = await domain.read(addressIn(address));
        output += operands.length > 1 ? `==> ${addressIn(address)} <==\n${text}\n` : text;
      }
      return output;
    }
    case "search": {
      expect('memory-axi search "words"', 1);
      return searchText(await (await open()).search(operands.join(" "), values.catalog), limit);
    }
    case "write": {
      expect("memory-axi write ADDRESS [FILE]", 1, 2);
      const [address = ""] = operands;
      const file = operands.at(1);
      const domain = await open();
      const text = file === undefined ? await readStream(stdin) : await readFile(file, "utf8");
      const saved = await write(domain, addressIn(address), text, values.replace === true);
      return `${saved.source} ${saved.unchanged ? "unchanged" : saved.created ? "created" : "replaced"}\n`;
    }
    case "mv": {
      expect("memory-axi mv ADDRESS ADDRESS", 2, 2);
      const [from = "", to = ""] = operands;
      return `${(await (await open()).move(addressIn(from), addressIn(to))).source} saved\n`;
    }
    case "rm": {
      expect("memory-axi rm ADDRESS...", 1);
      const domain = await open();
      let output = "";
      for (const address of operands)
        output += `${(await domain.remove(addressIn(address))).source} deleted\n`;
      return output;
    }
    default: {
      throw new UsageError(`There is no command ${command}.`);
    }
  }
}
