# How other extensions work with the new tools

Status: proposal of 2026-12-28. **Decided** on 2026-12-28 are the commands `linear-axi`, web search and `circus`, and the address for memory.

A newer proposal replaces the tools of computer use with commands, see [Computer use](computer-use.md).

## Today

An extension adds an address, such as `linear:` or `computer:`, to `read`, `search` and the editing tools. It uses three interfaces of Pi Agent IDE. It can also add its own views, selections and rules to our tools. The model must therefore learn what each address can do, and the guides explain it.

Four extensions can also work without Pi Agent IDE. At the start they check if the IDE accepts their addresses. If it does not, they add their own tools:

| Extension    | Its own tools                                                                             | Made from                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Computer use | `computer_read`, `computer_search`, `computer_delete`, beside `computer_click` and others | Its own code                                                                                                                 |
| Linear       | Address and command                                                                       | **Decided**: text through `read` and `edit`, all other work with `linear-axi`. See [Text of services](#text-of-services)     |
| GitHub       | Address and command                                                                       | **Decided**: text through `read` and `edit`, all other work with `gh` or `gh-axi`. See [Text of services](#text-of-services) |
| Unity        | `unity_read` and `unity_search`, always beside `unity_call`                               | Our old `read` and `search`, as a copy                                                                                       |

Memory, tasks, `herdr:` and `session:` work only with the IDE.

## Direction: every address is text

The user chose this direction on 2026-12-28. Addresses stay. `read` gives the text of an address, `edit` changes this text, and a script searches in it. The extension behind the address does the rest. The model needs no `search` tool and learns nothing for a new address.

```js
const task = await read("task://ABC-1/state");
await edit("task://ABC-1/state", (text) => text.replace("- [ ] test", "- [x] test"));
await bash("rg -n -C2 timeout", { stdin: task });
```

An integration takes one of three forms:

1. **An address in `read` and `edit`**, if the source is text and lives in this Pi or its project.
2. **A command in `bash`**, if models already know the program, or people and other programs need it outside Pi.
3. **Own tools of the extension**, if they return pictures, keep an open connection, or start something in this Pi.

An extension cannot add a view, a parameter or a selection to `read` and `edit`.

| Integration                                        | Form      | Result                                                                                                                     |
| -------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------- |
| Linear                                             | Command   | `linear-axi`. It exists                                                                                                    |
| GitHub                                             | Command   | `gh`, or `gh-axi`. Both exist                                                                                              |
| Memory                                             | Address   | **Decided**: `read` and `edit` for text, `memory-axi` for actions. See [Memory](#memory)                                   |
| `herdr:`                                           | Command   | **Decided**: `circus`. See [Agents of Herdr](#agents-of-herdr)                                                             |
| `replicate`, `subagent`, `tame`, `park`, `restore` | Command   | **Decided**: `circus agents`. A separate task adds the profiles there                                                      |
| `task://`                                          | Address   | Agents read and change the text of a task about 4,600 times in 7 days, more than any other address. `edit` fits this work  |
| `session:`                                         | Address   | Only text. `read` with `filter` replaces the search                                                                        |
| Web search                                         | Command   | **Decided**: a new command, such as `websearch-axi`, in its own repository, as `linear-axi`. See [Web search](#web-search) |
| `docs:`                                            | Address   | Only text                                                                                                                  |
| Computer use                                       | Own tools | It changes to its own tools without new code. 69 of 81 direct reads use views, and `computer_read` has them                |
| Unity                                              | Own tools | `unity_read`, `unity_search` and `unity_call`, on its own small code                                                       |
| Statistics of skills                               | Neither   | It needs the event "this file was read". The event stays                                                                   |

**Decided** on 2026-12-28: the commands for Linear and GitHub do not ask the user before a dangerous action.

## Help in place of guides

**Decided** on 2026-12-28: no guide comes by itself. An agent can still read a guide by its address. In place of the guides:

- An address without a target gives a short help, as a program without arguments: `read("task://")`.
- The description of `read` lists the addresses in one line and says this.
- An error shows the correct form and an example. Today `read("linear:")` gives only `LINEAR_INVALID_URL: linear:`.
- A rule in a guide that prevents damage moves into the error or the result that needs it. We read each guide before we remove it.

In 7 days and 381 sessions, guides came by themselves 617 times and added 4.1 million characters. Agents named a guide in their calls 717 times in 162 sessions, and used `--help` 297 times in 84 sessions.

## Text of services

**Decided** on 2026-12-28: the addresses of Linear and GitHub stay for text, such as the description of an issue, a comment, a document or the body of a pull request. The extension behind the address calls the existing program. It has no own API client, login or cache.

```js
await edit("linear:ABC-1", (text) => text.replace("- [ ] test", "- [x] test"));
await bash("linear-axi issues update --id ABC-1 --state Done");
```

The rule is short: text has an address, and an action is a command. States, labels, lists, search and merges are commands.

We checked this on 2026-12-28 with a prototype of about 60 lines for the description of a Linear issue and the body of a GitHub issue:

| Check                                           | Result                                     |
| ----------------------------------------------- | ------------------------------------------ |
| Read an issue of Linear                         | 0.9 seconds, 3,908 characters              |
| Read an issue of GitHub                         | 0.7 seconds                                |
| Write to Linear with an old version of the text | Refused by `linear-axi`, nothing saved     |
| Write the same text to Linear                   | 1.8 seconds, the text is the same after it |

The own code for Linear and GitHub had about 27,000 lines. The integration for GitHub is already gone (LPT-3278), and `gh-axi` replaces its actions.

**Confirmed** on 2026-12-28: the address `github:` comes back for text. It is a small new source that calls `gh`, and not the old integration. Most of the code for Linear can go. The notices, such as the end of CI, stay.

**Decided** on 2027-01-01: the addresses of services are extensions in `integrations/`, and no part of the IDE. Each one registers its protocol when it loads, and a user can install another one in its place.

Open for the implementation:

- `gh` does not check the version of the text. The extension reads the text again directly before it writes. A small gap remains.

`github:` exists since 2026-12-28 (`integrations/github`), the first source of `registerSource`:

| Address                                    | What it is                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| `github:owner/repo/issues/12`              | The description. `/pull/12` and `#12` are the same                        |
| `github:owner/repo/issues/12/title`        | The title                                                                 |
| `github:owner/repo/issues/12/comments`     | All comments and reviews in one read-only text, each with its own address |
| `github:owner/repo/issues/12/comments/new` | `write` creates a comment and returns its address                         |
| `github:owner/repo?query=words`            | The texts of all issues and pull requests with the words                  |

Checks on 2026-12-28:

- With the real GitHub: a read takes 0.6 to 0.9 seconds. A search that found 290 issues and pull requests, 527,000 characters, took 4.9 seconds. A change of a pull request description and the change back took 3.5 and 4.1 seconds.
- With a `gh` that answers from a file: three models got only the address in the request. sol, Haiku and DeepSeek solved four tasks each, 12 of 12 correct: correct a description, find a word, write a comment, and correct one comment of a pull request. No model used `gh` or a guide.
- Not tested: the creation and the change of a comment with the real GitHub, and GitHub Enterprise.

`linear:` exists since 2026-12-28 (`integrations/linear`). It calls `linear-axi` 0.4.2, and replaces the old code of `pi-agent-linear` with 12,164 lines:

| Address                        | What it is                                                          |
| ------------------------------ | ------------------------------------------------------------------- |
| `linear:ABC-1`                 | The description of an issue                                         |
| `linear:ABC-1/title`           | Its title                                                           |
| `linear:ABC-1/comments`        | All its comments in one read-only text, each with its own address   |
| `linear:ABC-1/comments/new`    | `write` creates a comment and returns its address                   |
| `linear:document/ID`, `/title` | A document. `ID` is the end of its web address                      |
| `linear:?query=words`          | The texts of all issues and comments that contain each of the words |

Checks on 2026-12-28 with the real Linear:

- A read takes 0.7 to 0.8 seconds, a search with few results 1.4 seconds.
- In a temporary issue: `edit` and `write` of the description, the title and a comment, a new comment, an empty description and an empty title, which Linear refuses.
- The search in issues and comments is exact. For 8 words in 841 issues and 3,793 comments it missed nothing and gave nothing without the word.
- The search does not read documents, because Linear cannot do it exactly: its own document search found 35 of 408 documents with `timeout`. A complete read of 1,806 documents takes 75 seconds. The help of the address says this and names the command.
- `linear-axi` compares the version of a description and a document directly before it writes. A title and a comment have no version, so the source reads them again before the write, as for GitHub.

With a `linear-axi` that answers from a file, three models got only the address in the request: sol, Haiku and DeepSeek solved five tasks each, 15 of 15 correct (correct a description, find a word, write a comment, correct one comment, correct a document).

A document has comments too. `linear:` does not read them, and `linear-axi` cannot create them.

## Search in services

**Decided** on 2026-12-28: an address with `?query=` gives the texts that contain the words. The service selects them, and `rg` or `filter` then does the exact search.

```js
const found = await read("linear:?query=timeout");
await bash("rg 'timeout.{0,20}\\d+ ?s'", { stdin: found });
// linear:ABC-7:3:The request ends with a timeout after 20 s
```

- The form is the same for each source: `linear:?query=`, `github:owner/repo?query=`, `task://?query=`, `memory://?query=`. `task://` and `memory://` have it today, `task://` also with filters such as `status`.
- Each line starts with its address, as in the output of `rg`. The agent can give this address to `read` or `edit`. A task gives `task://ID/title:1:text` and `task://ID/description:2:text`.
- `task://` with Linear uses the same exact filter as `linear:` since 2026-12-28. The search before it cut a description after 500 characters and also returned tasks without the word.
- The extension reads all pages. If there are too many results, it throws and asks for a narrower query. It never gives a part as the complete result.
- A source on this machine, such as the memory, can also give everything with `*`.
- Each source searches in its own way: Linear with GraphQL, GitHub with its own search, the memory and local tasks by reading the files. We build no own GraphQL and no SQL database. A database needs a copy of all data, and this copy becomes old.
- Unity keeps `unity_search`, because it has its own tools.

Checks on 2026-12-28 with prototypes on real data:

| Search                                                     | Result                                                                                                                       |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Linear, `timeout`, GraphQL with an exact filter            | All 240 issues with complete texts, 1.4 million characters, 5 requests, 6.8 seconds. `rg` with a pattern then found 13 lines |
| Linear, `work-list`, the same way                          | The one correct issue, 1.9 seconds                                                                                           |
| Linear, `timeout`, `linear-axi issues list --query --full` | Not usable: each description was cut to 500 characters, and only 18 of the first 50 issues showed the word                   |
| GitHub, `timeout`, `gh search issues`                      | The first 50 issues and pull requests with complete texts, all with the word, 1.3 seconds                                    |

The search of GitHub finds words and not parts of words, and gives 1,000 results at most. `github:` reads all pages. GitHub also finds words in comments, but the result holds only titles and descriptions: 9 of 290 results had the word only in a comment.

## Memory

**Decided** on 2026-12-28: memory keeps its address. This replaces the earlier decision for a command.

```js
await read("memory://"); // the list of catalogs, as today
await edit("memory://technology/pi", (text) => text.replace("old", "new"));
const hits = await read("memory://*", { filter: (line) => line.includes("timeout") });
```

The extension checks each change and saves it in Git, as today.

**Decided** on 2026-12-28: `memory://` is only for text. Search, rename, delete and all other actions are commands of a separate program, `memory-axi`, as with GitHub and Linear. Agents without our extension then also have access to the memory.

```sh
memory-axi search "red box"            # the records with all the words, and the lines that match
memory-axi mv toys/top toys/spinning-top
memory-axi rm toys/kite
memory-axi write toys/ball < ball.md   # for agents without memory://
```

The program is in the package `pi-agent-data`, because it uses the same code for the configuration, the rules of a record, the lock and the commits. The extension puts it into the `PATH` of the shells of Pi. A global install gives it to all other agents.

`memory://*` gives all records as one text, and `memory://technology/*` gives one catalog. Each line starts with the address of its record, as in the output of `rg`: `memory://technology/pi:12:text`. The result of `filter` or `rg` then shows where a line comes from. `await bash("rg timeout", { stdin: await read("memory://*") })` does the same with `rg`. The store of the user has 783 records with 1.9 million characters. This is small for a script and too much for the context of a model, so a script must filter it. `memory-axi search` does the ordinary search without a script.

## Agents of Herdr

**Decided** on 2026-12-28: `circus` replaces the complete integration of Herdr. What is missing is added to `circus` and not to the IDE. Pi Agent IDE then has no integration of Herdr.

```js
await bash('circus agents start "Review src/x.ts. Read-only."');
await bash('circus send t7 "Use the new config"');
text((await bash("circus agents last t7")).output);
```

| Today                       | With `circus`                                        | Test on 2026-12-28 with small helpers                                                                                  |
| --------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Write to `herdr:t7`         | `circus send t7 "..."`                               | The helper received `<hc from="t215n">...</hc>`, the address of the Pi that ran the script                             |
| Read `herdr:t7`             | `circus agents last t7`, `circus read t7`            | Both work, also for a helper that sleeps                                                                               |
| `subagent`                  | `circus agents start "..."`                          | Works. The helper lives on after the command of `bash` ends                                                            |
| `replicate`                 | `circus agents start --fork "..."`                   | The copy knew a word from the earlier conversation                                                                     |
| Message when a helper stops | Comes by itself                                      | Came after each stop, with the last answer. It does not come if the script itself waits with `circus wait`             |
| `tame`                      | `circus agents claim t7`, `circus agents release t7` | Both work. `circus` refuses to claim the helper of another agent                                                       |
| `park`, `restore`           | `circus sleep t7`, then `circus send t7 "..."`       | The message woke the helper, and it still knew the conversation. An idle helper also sleeps by itself after 15 minutes |

A program that a script starts with `circus run --bg` ends together with the command of `bash`. Helpers start with `circus agents start`.

The integration with 10,692 lines is removed since 2026-12-28. The profiles of the user, which were missing, exist: `circus agents profiles` lists them, and `circus agents start --profile NAME` uses one.

Two parts of it stay useful and use `circus` now:

- After a compaction and a reload, the list of live processes also names the agents that this agent started. It comes from `circus ls --json`.
- The memory of a task names the terminal and the machine of each agent that is bound to it.

These parts are gone:

- **Stops that need nothing.** `circus` also reports the stop of a helper that only waits for its own helper. Our extension did not wake the owner for it. This costs some extra turns. We propose the same rule in `circus`.
- **Open questions of a helper.** Our extension told the owner that a helper waits for an answer of the user.
- **`pi-reload-all` and `pi-restart-all`**, two commands for the user that reloaded all Pi agents of one machine. **Decided** on 2026-12-28: they have no replacement. The user restarts a chat himself.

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

`websearch-axi` 0.1.0 exists since 2026-12-28. It has about 330 lines and no dependencies, and the package `pi-web-search` with 9,843 lines is removed.

- It gives 10 pages or 30 pictures without `--limit`, and up to 100 with it. `images --like FILE` finds similar pictures, as before.
- Ten real searches of the last two days worked, each in 1 to 3 seconds.
- Three models solved three tasks each with the real search, 9 of 9 correct: find a price page, find three versions at the same time, find pictures of a size. The system prompt had one sentence: "The program websearch-axi searches the web and pictures."
- **Proposal, not decided:** this sentence goes into the instructions of the user. A model cannot know a program that nobody names.

## What an address needs

One interface replaces the three of today:

```ts
registerSource({
  scheme: "task:",
  example: "task:ABC-1",
  read: (address) => Promise<string>,
  file: (address) => Promise<string | undefined>, // optional
  write: (address, text, before) => Promise<string | void>, // optional
});
```

- The extension gives and takes complete text. `filter`, `map`, the change function, the short errors and the display are our work, one time for all sources.
- `before` is the text that the change function received. The source compares it with its current text, so the change of another agent is not lost.
- `write` can return an address. A new task needs this: `write("task://new", text)` tells the agent which task it created.
- `file` gives the path of a local file that has the text. The largest of 1,621 sessions on this machine has 550 MB in its file, and one JavaScript string cannot hold that. `filter` goes through such a file in 2.7 s, without the complete text in memory.
- A source that throws gives an ordinary error in the script.
- Without `write`, the address is read-only.
- `example` is the address that the description of `read` shows to the model.

It exists since 2026-12-28 in `src/api/source.ts`, and `github:`, `linear:`, `task://` and `memory://` use it. Since 2026-12-29 `session:` of `pi-compact` uses it too, with `file`.

## Evidence

On 2026-12-28 three models changed the State of a task in a local store with the code of this branch. The request named the address and `edit`. gpt-6.2-sol, claude-haiku-5-5 and deepseek-v4.1-flash each did it with one read and one correct `edit`. The store kept the old version.

Before that, claude-haiku-5-5 got the same task without the name `edit`. The guide for tasks came with the first read, and the model then used the old tool `replace`. The branch still has the old tools, so this shows only that they compete with `edit`.

After step 3 the same models solved 14 of 15 tasks with `task://` and `memory://`, see [the plan](plan.md#3-read-and-edit-for-addresses). `write` returns the address that it created. No guide comes by itself: errors show the correct form, and `memory://` shows the form of a record.

Not tested: two agents that change the same task at the same time, and Supabase.

## Order

The extensions can keep their present interfaces at first. A thin layer in `read` and `edit` takes only the text from them. After that we replace the three interfaces with `registerSource`.

The new IDE must refuse `computer:`. Computer use then changes to its own tools at the next start.

Two things need work before we remove the old tools:

1. GitHub and Unity build their own tools from our old code (`pi-agent-ide/api/standalone`). Unity needs its own small `unity_read` and `unity_search`. GitHub keeps only its notices and the small source for its text.
2. `session:` adds a heading and shows only 50 lines at a time. It must give the text itself.

## What we lose

- **Questions before a dangerous action.** The extensions for Linear and GitHub ask the user before some actions, for example a deletion. A command in `bash` does not ask.
- **The login of the GitHub App.** `gh` uses the login of the user, or a token that the user gives it.
- **One way for everything.** Text has an address, and actions are commands. An agent can also read the text with the command, and both ways give the same text.

## Open questions

1. How fast is `read` with `filter` for the archive of a large session? 200 sessions on this machine have files of about 10 MB or more, and the largest has 550 MB.
