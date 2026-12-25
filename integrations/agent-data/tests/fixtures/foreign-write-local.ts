// Save a section as another agent would: node foreign-write-local.ts <folder> <task> <section> <expected-version> <body>
import { createLocalProviders } from "#agent-data/local/index.ts";

const [folder, task, section, expected, body] = process.argv.slice(2);
if (!folder || !task || !section || expected === undefined || body === undefined)
  throw new Error("usage: foreign-write-local.ts <folder> <task> <section> <expected> <body>");
const providers = createLocalProviders({ folder, taskPrefix: "TEST" });
const saved = await providers.state.writeSection(task, section, body, {
  expectedVersion: Number(expected),
  author: "foreign-agent",
});
console.log(`foreign write ${JSON.stringify(saved)}`);
