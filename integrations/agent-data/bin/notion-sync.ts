#!/usr/bin/env node
// Push the memory repository and mirror its committed records to a Notion data source.
// Configuration: ~/.config/pi-agent-memory/notion.json (or PI_AGENT_MEMORY_NOTION_CONFIG) with
// { "token", "dataSourceId", "repository", "store" }. Keep the file private (mode 600).
import { Client } from "@notionhq/client";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  mirrorToNotion,
  pushRepository,
  readCommittedRecords,
} from "#agent-data/memory/notion-sync.ts";

const NOTION_VERSION = "2026-03-11";
const configFile =
  process.env.PI_AGENT_MEMORY_NOTION_CONFIG ??
  path.join(homedir(), ".config", "pi-agent-memory", "notion.json");

const config = JSON.parse(await readFile(configFile, "utf8")) as Record<string, unknown>;
function setting(key: string): string {
  const value = config[key];
  if (typeof value !== "string" || !value) throw new Error(`${configFile}: missing "${key}".`);
  return value;
}
const token = setting("token");
const dataSourceId = setting("dataSourceId");
const repository = setting("repository");
const store = setting("store");

let failed = false;
try {
  const pushed = await pushRepository(repository);
  console.log(`Git: pushed ${pushed} commit(s).`);
} catch (error) {
  failed = true;
  console.error(`Git push failed: ${error instanceof Error ? error.message : String(error)}`);
}

const { records, skipped } = await readCommittedRecords(repository, store);
for (const problem of skipped) console.error(`Skipped ${problem}`);
const client = new Client({ auth: token, notionVersion: NOTION_VERSION });
const counts = await mirrorToNotion({
  client: {
    dataSources: {
      retrieve: (args) => client.dataSources.retrieve(args),
      update: (args) =>
        client.dataSources.update({ ...args, properties: args.properties as never }),
      query: (args) => client.dataSources.query(args),
    },
    pages: {
      create: (args) => client.pages.create(args),
      update: (args) => client.pages.update(args as never),
      updateMarkdown: (args) => client.pages.updateMarkdown(args as never),
    },
  },
  dataSourceId,
  records,
  repositoryName: path.basename(repository),
});
console.log(
  `Notion: ${counts.created} created, ${counts.updated} updated, ${counts.trashed} trashed, ${counts.unchanged} unchanged.`,
);
if (failed || skipped.length > 0) process.exitCode = 1;
