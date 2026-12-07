// Run with node inside the terminal under test: writes `lines` unicode lines in chunks of
// varying sizes so that the writes, the PTY and the pages split text anywhere. An optional
// second argument keeps the process alive for that many seconds afterwards.
import { unicodeLine } from "./text-lines.ts";

const lines = Number(process.argv[2]);
const lingerSeconds = Number(process.argv[3] ?? 0);
let pending = "";
let size = 1;
for (let index = 0; index < lines; index += 1) {
  pending += unicodeLine(index);
  if (pending.length >= size) {
    process.stdout.write(pending);
    pending = "";
    size = 1 + ((size * 7 + 13) % 9000);
  }
}
process.stdout.write(pending);
if (lingerSeconds > 0) setTimeout(() => {}, lingerSeconds * 1000);
