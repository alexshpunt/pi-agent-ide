# How other extensions work with the new tools

Status: proposal of 2026-12-28. **Decided** are only the commands: `linear-axi`, memory, and web search (2026-12-28).

## Today

An extension adds an address, such as `linear:` or `computer:`, to `read`, `search` and the editing tools. It uses three interfaces of Pi Agent IDE. It can also add its own views, selections and rules to our tools. The model must therefore learn what each address can do, and the guides explain it.

Four extensions can also work without Pi Agent IDE. At the start they check if the IDE accepts their addresses. If it does not, they add their own tools:

| Extension    | Its own tools                                                                             | Made from                                             |
| ------------ | ----------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Computer use | `computer_read`, `computer_search`, `computer_delete`, beside `computer_click` and others | Its own code                                          |
| Linear       | Eight `linear_*` tools                                                                    | Its own code                                          |
| GitHub       | `github_*` tools                                                                          | Our old `read`, `search` and editing tools, as a copy |
| Unity        | `unity_read` and `unity_search`, always beside `unity_call`                               | Our old `read` and `search`, as a copy                |

Memory, tasks, `herdr:` and `session:` work only with the IDE.

## Proposal: three forms

An integration takes the first form that fits.

1. **A command in `bash`**, if the service also works outside Pi. The agent, the user and other programs use the same command.
2. **An address in `read` and `edit`**, if the source is only text.
3. **Own tools of the extension**, if they return pictures, keep an open connection, or start something in this Pi.

An extension does not change our tools. It cannot add a view, a parameter or a selection to `read` and `edit`.

| Integration                        | Form      | Result                                                                                                                     |
| ---------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------- |
| Linear                             | Command   | `linear-axi`. It exists                                                                                                    |
| GitHub                             | Command   | `gh`, or `gh-axi`. Both exist                                                                                              |
| Memory                             | Command   | A new command that searches, reads and writes records                                                                      |
| `herdr:`                           | Command   | `hc` exists and lists terminals, reads them, sends text and waits. The short timeline of a Pi agent is missing there       |
| `replicate`, `subagent` and others | Own tools | No change. They start an agent that reports to this Pi                                                                     |
| `task://`                          | Address   | Agents read and change the text of a task about 4,600 times in 7 days, more than any other address. `edit` fits this work  |
| `session:`                         | Address   | Only text. `read` with `filter` replaces the search                                                                        |
| Web search                         | Command   | **Decided**: a new command, such as `websearch-axi`, in its own repository, as `linear-axi`. See [Web search](#web-search) |
| `docs:`                            | Address   | Only text                                                                                                                  |
| Computer use                       | Own tools | It changes to its own tools without new code. 69 of 81 direct reads use views, and `computer_read` has them                |
| Unity                              | Own tools | `unity_read`, `unity_search` and `unity_call`, on its own small code                                                       |
| Statistics of skills               | Neither   | It needs the event "this file was read". The event stays                                                                   |

## Web search

One command replaces `web_search`, `image_search`, `wait_for_web_searches` and the address `websearch:`.

```js
text((await bash('websearch-axi "pi extension lifecycle" --limit 20')).output);
await bash('websearch-axi images "eiffel tower at night"');
```

- It uses Serper and the key that the user has already, from `websearch.json` or `SERPER_API_KEY`.
- It prints all results that it received. An agent can use `rg` on them, so we need no saved results. Agents searched in saved results 2 times in 7 days.
- Several searches at the same time are `Promise.all` or `background: true` of `bash`. Our own background work and its tool to wait go away. In 7 days it had 87 starts of 755 searches, and 4 waits.
- The unused code for the other providers does not move to the new repository.

We lose the card with the sources in the terminal interface. The user sees an ordinary `bash` call.

## What an address needs

One interface replaces the three of today:

```ts
registerSource({
  scheme: "task:",
  read: (address) => Promise<string | AsyncIterable<string>>,
  write: (address, text, before) => Promise<string | void>, // optional
});
```

- The extension gives and takes complete text. `filter`, `map`, the change function, the short errors and the display are our work, one time for all sources.
- `before` is the text that the change function received. The source compares it with its current text, so the change of another agent is not lost.
- `write` can return an address. A new task needs this: `edit("task://new", () => text)` tells the agent which task it created.
- `read` can also give the text in parts. The largest of 1,621 sessions on this machine has 550 MB in its file, and one JavaScript string cannot hold that. `filter` then works without the complete text in memory.
- A source that throws gives an ordinary error in the script.
- Without `write`, the address is read-only.

## Order

The interfaces of the IDE have a version. If the new IDE does not accept the old version, computer use, Linear and GitHub change to their own tools at the next start. So these extensions do not have to move on the same day. This is what the code does. We did not test it with the new IDE, because it does not exist yet.

Two things need work before we remove the old tools:

1. GitHub and Unity build their own tools from our old code (`pi-agent-ide/api/standalone`). Unity needs its own small `unity_read` and `unity_search`. For GitHub we remove the extension, or keep only its notices.
2. Memory, tasks and `pi-compact` have no second mode. They move together with step 3 and step 4 of the [plan](plan.md).

## What we lose

- **Questions before a dangerous action.** The extensions for Linear and GitHub ask the user before some actions, for example a deletion. A command in `bash` does not ask.
- **The login of the GitHub App.** `gh` uses the login of the user, or a token that the user gives it.
- **One way for everything.** The agent uses `linear-axi issues view` in place of `read("linear:...")`. Models know this form from other programs.

## Open questions

1. `herdr:` in full: does `hc` get the timeline of a Pi agent, or do we add a small command? The timeline is not only cut text. It drops old steps first and keeps the last answer, the open question and the error.
2. Search in `task://`, 210 calls in 7 days: `read("task://?q=words")`, or `linear-axi` for tasks in Linear?
3. How fast is `read` with `filter` for the archive of a large session? 200 sessions on this machine have files of about 10 MB or more, and the largest has 550 MB.
