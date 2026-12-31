# Memory

The user's memory store holds Markdown records: one piece of knowledge per record, grouped in catalogs. Reach it through `memory://` addresses with the ordinary tools. Pi checks every change and saves it; when the store is in a Git repository, the change is committed before the tool returns. Never edit the store's files directly: file tools refuse it, and shell changes are not committed.

## Addresses

- `memory://`: the catalogs with their descriptions and record counts.
- `memory://<catalog>`: the catalog's description and its records, each with kind and summary.
- `memory://<catalog>/<name>`: a record. Names use lowercase letters, digits and hyphens, without `.md`.
- `memory://<catalog>/_catalog`: the catalog's own description, a record with `kind: catalog`.
- `memory://<name>`: a record outside any catalog, when no catalog has that name. Prefer catalogs.

- `memory://?query=words`, `memory://<catalog>?query=words`: the complete records that contain all the words, each line as `address:line:text`.
- `memory://*`, `memory://<catalog>/*`: the same form with all records, for your own search in a script.

## Work with records

```js
await read("memory://toys/top");
await edit("memory://toys/top", (text) => text.replace("top drawer", "red box"));
await write("memory://toys/kite", record); // creates it, or replaces a record that you read
```

The command `memory-axi` does the rest in the shell, also for agents without `memory://`:

```sh
memory-axi search "red box"        # the records with all the words, and the lines that match
memory-axi mv toys/top toys/spinning-top
memory-axi rm toys/kite            # a record, or an empty catalog
```

## Record format

```markdown
---
kind: fact
summary: Where the spinning top is kept.
date: 2026-11-22
source_session: 01a20398-72f4-767d-a101-8fa3dacefda6
tags: [toys]
---

> "It's in the top drawer."
```

- The front matter starts the record.
- `kind`: `fact` for the user's own statement, `reading` for an interpretation, `episode` for a past event or conversation. A catalog's `_catalog` record has `kind: catalog` and no date or session.
- `summary`: one line, written as a search card: recall matches the user's message against summaries only, never bodies. Name the subject and its concrete hooks: people, places, names, dates, numbers, and key terms in both languages when the conversation mixes them.
- `date`: when the statement was made, as `YYYY-MM-DD`.
- `source_session`: the ID of the session where it was said. In Pi, the system prompt names the current one.
- `tags`: optional list of strings.

A record in a catalog needs that catalog's `_catalog` record first.

## Memory in Circus

In a project whose memory is in Circus, `memory://` gives the personal memory of the user there. The addresses stay the same, with these differences:

- `hc memory` shows the same records. It names a record by its number, such as `m12`, and a link to it is `[[m12]]`. In `memory://`, the link is `[[catalog/name]]`, and both forms work in a text that you write.
- The kinds are `fact`, `reading` for what a book or an article says, `interpretation` for how somebody understands the facts, `episode`, `decision` and `lesson`.
- Circus keeps the chat that stored a record first. Leave out `source_session`: a change of it has no effect.
- Tags have no field in Circus. The `tags` that you write become the last line of the text.
- A record always needs a catalog. If the name of a record is not a possible address, its number is the address, such as `memory://toys/m12`.
- The user sees each change in the chat and can undo it.

## Errors

An error names the problem and the next step. With `MEMORY_REFUSED`, the store does not permit the change, so do not try again without a change. A failed change writes and commits nothing. After `MEMORY_COMMIT_FAILED`, `MEMORY_BUSY` or `MEMORY_FAILED`, try once more, then tell the user.
