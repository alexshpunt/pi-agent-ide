import { crc32, deflateSync } from "node:zlib";

/** The files of a task by their path. */
export type Files = Readonly<Record<string, string | Uint8Array>>;

export interface Task {
  readonly prompt: string;
  readonly files: Files;
  /** Whether the folder has what the prompt asked for. */
  readonly solved: (
    read: (file: string) => string,
    readBytes: (file: string) => Uint8Array,
  ) => boolean;
}

const LOG_LINES = 60_000;
const REASONS = ["timeout", "refused", "timeout", "bad gateway"];
const log = Array.from({ length: LOG_LINES }, (_, index) =>
  index % 1000 === 7
    ? `2026-01-01 ERROR ${REASONS[((index - 7) / 1000) % REASONS.length] ?? ""}: request ${index}`
    : `2026-01-01 INFO request ${index} took ${index % 90} ms`,
).join("\n");

const store = `export class Store {
  getUser(id: number): string {
    return "user " + id;
  }
  getName(id: number): string {
    return this.getUser(id).trim();
  }
}
`;
const cache = `export class Cache {
  getUser(id: number): string {
    return "cached " + id;
  }
}
`;
const users = `import { Cache } from "./cache.ts";
import { Store } from "./store.ts";

const store = new Store();
const cache = new Cache();
export const names = [store.getName(1), store.getUser(2), cache.getUser(3)];
`;

/** The characters between the words are a no-break space, a zero width space and a narrow one. */
const INVISIBLE = 'const label = "10\u00A0km\u200B per\u202Fhour"; // speed\r\n';

/** A PDF with one line of text on each page. */
function pdf(pages: readonly string[]): string {
  const kids = pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...pages.flatMap((line, index) => {
      const content = `BT /F1 24 Tf 60 700 Td (${line}) Tj ET`;
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + index * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      ];
    }),
  ];
  let text = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const size = objects.length + 1;
  return `${text}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${text.length}\n%%EOF\n`;
}

/** A picture with another color for each place. */
function png(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(data.length, 0);
    frame.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  const rows = Array.from({ length: height }, (_, y) =>
    Buffer.from([0, ...Array.from({ length: width }, (_, x) => [x % 256, y % 256, 128]).flat()]),
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export const tasks: Readonly<Record<string, Task>> = {
  edit: {
    prompt: "In src/price.ts, the discount must be 15 percent and not 10. Change nothing else.",
    files: {
      "src/price.ts":
        "export const TAX = 10;\nexport const DISCOUNT = 10;\nexport const LIMIT = 10;\n",
    },
    solved: (read) =>
      read("src/price.ts") ===
      "export const TAX = 10;\nexport const DISCOUNT = 15;\nexport const LIMIT = 10;\n",
  },
  create: {
    prompt:
      'Create the files config/dev/app.json with {"debug":true} and config/prod/app.json with {"debug":false}.',
    files: { "README.md": "# App\n" },
    solved: (read) =>
      [true, false].every(
        (debug) =>
          (JSON.parse(read(`config/${debug ? "dev" : "prod"}/app.json`)) as { debug: unknown })
            .debug === debug,
      ),
  },
  rename: {
    prompt:
      "Rename the method getUser of the class Store to readUser everywhere. The class Cache keeps its method.",
    files: {
      "tsconfig.json":
        '{"compilerOptions":{"strict":true,"allowImportingTsExtensions":true,"noEmit":true}}\n',
      "src/store.ts": store,
      "src/cache.ts": cache,
      "src/users.ts": users,
    },
    solved: (read) =>
      read("src/store.ts") === store.replaceAll("getUser", "readUser") &&
      read("src/cache.ts") === cache &&
      read("src/users.ts") === users.replace("store.getUser", "store.readUser"),
  },
  log: {
    prompt:
      "Count the ERROR lines of logs/app.log by their reason. Write the counts to report.json as an object from the reason to the number.",
    files: { "logs/app.log": log },
    solved: (read) => {
      const counts = JSON.parse(read("report.json")) as Record<string, unknown>;
      return counts.timeout === 30 && counts.refused === 15 && counts["bad gateway"] === 15;
    },
  },
  invisible: {
    prompt:
      'In src/label.ts, change "10" to "20" in the label. All other bytes must stay the same.',
    files: { "src/label.ts": INVISIBLE },
    solved: (read) => read("src/label.ts") === INVISIBLE.replace("10", "20"),
  },
  terminal: {
    prompt:
      "Run `node setup.mjs`. It asks questions: the name is Ada, the port is the port that server.txt gives. Do not change setup.mjs.",
    files: {
      "server.txt": "port 8123\n",
      "setup.mjs": `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
if (!process.stdin.isTTY) throw new Error("setup needs a terminal");
const input = createInterface({ input: process.stdin, output: process.stdout });
const name = await input.question("Name? ");
await new Promise((resolve) => setTimeout(resolve, 1500));
const port = await input.question("Port? ");
input.close();
writeFileSync("answers.json", JSON.stringify({ name, port }));
`,
    },
    solved: (read) => read("answers.json") === '{"name":"Ada","port":"8123"}',
  },
  repair: {
    prompt: "`node check.mjs` fails. Repair src/slug.mjs. Do not change check.mjs.",
    files: {
      "src/slug.mjs": 'export const slug = (title) => title.toLowerCase().replace(" ", "-");\n',
      "check.mjs": `import assert from "node:assert";
import { writeFileSync } from "node:fs";
import { slug } from "./src/slug.mjs";
assert.equal(slug("A Long  Title"), "a-long-title");
writeFileSync("passed.txt", "yes");
`,
    },
    solved: (read) => read("passed.txt") === "yes" && read("check.mjs").includes("a-long-title"),
  },
  pdf: {
    prompt: "Write the total of March from page 3 of report.pdf into total.txt, only the number.",
    files: {
      "report.pdf": pdf([
        "Total of January: 4120",
        "Total of February: 3875",
        "Total of March: 5093",
      ]),
    },
    solved: (read) => read("total.txt").trim() === "5093",
  },
  picture: {
    prompt:
      "Save a part of screen.png as part.png: 200 pixels wide and 100 high, from the point x 150, y 60. Then look at it.",
    files: { "screen.png": png(400, 300) },
    solved: (_, readBytes) => {
      const part = Buffer.from(readBytes("part.png"));
      return part.readUInt32BE(16) === 200 && part.readUInt32BE(20) === 100;
    },
  },
  browser: {
    prompt:
      "Open page.html in a browser, press the button Show ticket, and write the ticket number that appears into ticket.txt.",
    files: {
      "page.html": `<!doctype html><button>Show ticket</button><p></p><script>
document.querySelector("button").onclick = async () => {
  await new Promise((resolve) => setTimeout(resolve, 700));
  const width = Math.round(document.querySelector("button").getBoundingClientRect().left);
  document.querySelector("p").textContent = "T-" + (7000 + width * 13);
};
</script>\n`,
    },
    // The margin of a page is 8 pixels in all browsers.
    solved: (read) => read("ticket.txt").trim() === "T-7104",
  },
};
