// Run by tests/concurrency.test.ts as a separate process: create tasks in a shared folder.
import { createLocalProviders } from "#agent-data/local/index.ts";

const [folder, count, kind] = process.argv.slice(2);
const providers = createLocalProviders({ folder: folder ?? "", taskPrefix: "AGENT" });
const ids: string[] = [];
await Promise.all(
  Array.from({ length: Number(count) }, async (_unused, index) => {
    if (kind === "milestones") {
      ids.push(String((await providers.milestones.append("AGENT-1", { body: `m${index}`, author: "child" })).milestone.id));
    } else {
      ids.push((await providers.tasks.create({ title: `Task ${index}` })).task.id);
    }
  }),
);
console.log(JSON.stringify(ids));
