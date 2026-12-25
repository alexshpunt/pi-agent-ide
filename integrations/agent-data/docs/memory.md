# Memory

The user's memory store holds Markdown records: one piece of knowledge per record, grouped in catalogs. Reach it through `memory://` addresses with the ordinary tools. Pi checks every change and saves it; when the store is in a Git repository, the change is committed before the tool returns. Never edit the store's files directly: file tools refuse it, and shell changes are not committed.

## Addresses

- `memory://`: the catalogs with their descriptions and record counts.
- `memory://<catalog>`: the catalog's description and its records, each with kind and summary.
- `memory://<catalog>/<name>`: a record. Names use lowercase letters, digits and hyphens, without `.md`.
- `memory://<catalog>/_catalog`: the catalog's own description, a record with `kind: catalog`.
- `memory://<name>`: a record outside any catalog, when no catalog has that name. Prefer catalogs.

## Tools

- `read` an address. Read a record before you replace it with `write`.
- `search` with `path: "memory://"`, a catalog or a record finds text line by line; `regex:` queries work.
- `write` creates a record, or replaces the whole text of a record you read in this session.
- `replace`, `insert` and `delete` with a selection edit a record's text.
- `move` with `path` and `target` renames a record or moves it to another catalog.
- `delete` with `path` alone deletes a record, or an empty catalog given as `memory://<catalog>`.

In a Git store the tool result names the commit, such as `Committed 03727ec.` Copy is not supported: read a record and write a new one.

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
- `source_session`: the Pi session ID where it was said; the system prompt names the current one.
- `tags`: optional list of strings.

A record in a catalog needs that catalog's `_catalog` record first.

## Errors

A failed change writes and commits nothing. Fix the cause and try again.

- `MEMORY_FRONT_MATTER_MISSING`, `MEMORY_FRONT_MATTER_INVALID`: the record does not start with valid YAML between `---` lines.
- `MEMORY_KIND_INVALID`, `MEMORY_CATALOG_KIND_INVALID`: wrong `kind`.
- `MEMORY_SUMMARY_MISSING`, `MEMORY_SUMMARY_NOT_ONE_LINE`: write `summary` as one non-empty line.
- `MEMORY_DATE_INVALID`, `MEMORY_SESSION_INVALID`, `MEMORY_TAGS_INVALID`: that field breaks the format above.
- `MEMORY_ADDRESS_INVALID`: the address is not one of the forms above.
- `MEMORY_CATALOG_MISSING`: write `memory://<catalog>/_catalog` first.
- `MEMORY_CATALOG_NOT_EMPTY`: move or delete the catalog's records before deleting it.
- `MEMORY_NAME_TAKEN`: a catalog and a root record cannot share a name.
- `MEMORY_TARGET_EXISTS`: the move target exists.
- `MEMORY_NOT_FOUND`: the record or catalog does not exist; read `memory://`.
- `MEMORY_NOT_A_RECORD`, `MEMORY_READ_ONLY`: `memory://` and catalog listings cannot be edited; edit a record or `_catalog`.
- `MEMORY_READ_FIRST`: read the record, then write it again.
- `MEMORY_CONFLICT`: someone changed the record since you read it; read it again and redo your edit.
- `MEMORY_EMPTY_RECORD`: delete a record with `path` alone instead of emptying it.
- `MEMORY_COPY_UNSUPPORTED`, `MEMORY_MOVE_OUTSIDE`, `MEMORY_CATALOG_MOVE_UNSUPPORTED`: the operation is not supported.
- `MEMORY_TEXT_REQUIRED`: write the record as text `content`, not an image.
- `MEMORY_SEARCH_INVALID`: the `regex:` query is not a valid regular expression.
- `MEMORY_SEARCH_MULTILINE`: memory search matches within one line; omit `multiline`.
- `MEMORY_COMMIT_FAILED`: Git refused the commit and the change was undone; try again once, then tell the user.
- `MEMORY_BUSY`: another process held the store for too long and nothing changed; try again once, then tell the user.
- `MEMORY_DISABLED`: memory is not enabled for this project.
- `MEMORY_FAILED`: an unexpected error; try again once, then tell the user.

A change that leaves the files as Git already has them, such as deleting a record that was never committed, makes no commit; the tool result says so.
