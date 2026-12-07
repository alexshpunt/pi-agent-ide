// Run with node inside the terminal under test: writes `lines` numbered 64-byte lines as fast as
// the terminal takes them. An optional second argument keeps the process alive afterwards.
import { numberedLine } from "./text-lines.ts";

const lines = Number(process.argv[2]);
const lingerSeconds = Number(process.argv[3] ?? 0);
let pending = "";
for (let index = 0; index < lines; index += 1) {
  pending += numberedLine(index);
  if (pending.length >= 65_536) {
    process.stdout.write(pending);
    pending = "";
  }
}
process.stdout.write(pending);
if (lingerSeconds > 0) setTimeout(() => {}, lingerSeconds * 1000);
