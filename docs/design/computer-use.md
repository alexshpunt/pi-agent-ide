# Computer use: programs, not tools

Status: built on 2026-12-29 as the program [desktop-axi](https://github.com/alexshpunt/desktop-axi). The user accepted this design on the same day.

**Decided** by the user:

- `agent-browser` stays the command for web pages (2026-12-29), see [Browser](browser.md).
- We build our own program over our fork of Cua Driver, and the complete version at once. There is no prototype and no comparison with `agent-desktop` before it (2026-12-29).
- Version 2.0 comes without isolated sessions and without timed input (2026-12-29).
- Isolated sessions, Windows Sandbox, timed input and Safe mode get no replacement. An agent can use the `wsb` command of Windows or write a script (2026-12-31).
- The extension `pi-agent-computer-use` stays, for people who use Pi without Circus. It has no tools: it puts `desktop-axi` and `agent-browser` into `PATH` and names them in the system prompt (2026-12-31).

The user also gave this direction on 2026-12-29. It is the basis of the design:

- Computer use gets the new design too: commands that each agent can use, as with `gh-axi`, `linear-axi` and `circus`.
- One program works with applications, and one works with web pages.
- Circus contains both by default.

## Summary

| Question                               | Answer                                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| What does an agent use for windows?    | A new program, `desktop-axi`. It has the same words as `agent-browser`                                |
| What does an agent use for web pages?  | `agent-browser`, without a fork                                                                       |
| What does the work on Windows?         | Our fork of Cua Driver. The agent does not see it                                                     |
| Whose part is `agent-browser`?         | Neither of the IDE nor of computer use. Circus brings it                                              |
| Does the agent get a mouse?            | Yes, for points in a window. The program selects how it presses, and the real pointer is the last way |
| How does an agent see a picture?       | The program writes a PNG file, and the agent reads the file                                           |
| What happens to the `computer_` tools? | They go away, together with the addresses `computer:` and the guide                                   |

## Why the present form is wrong

Computer use has 18,368 lines of source, its own tools with `computer_` names, addresses with views, and a guide.

- **It costs too much.** For the same order on a web page, the models read 2,042,000 tokens with computer use and 138,000 with `agent-browser`. After each click, the answer contains a list of changes and on average 2.8 pictures.
- **Only Pi can use it.** Claude Code or Codex in Circus cannot call it.
- **Agents use a small part.** We counted the sessions of 30 days on one machine: 904 calls in 51 sessions. A script counts as one call.

| Used                          | Calls      |
| ----------------------------- | ---------- |
| Click, of these 76 on a point | 235        |
| Key or text                   | 109        |
| Scroll, all on a point        | 28         |
| Drag, all in one session      | 20         |
| JavaScript in a web page      | 115        |
| Another machine               | 7          |
| An isolated session           | 5          |
| Timed input, OCR, hover       | 2, 1 and 1 |

Pictures and trees of windows are the most frequent reads. The number of tasks behind these calls is not known, and some of them are tests of computer use itself.

## What exists for Windows

| Program                         | Good                                                                                | Not sufficient for us                                                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-desktop` 1.4.1 of Vercel | The sister of `agent-browser`: the same words, Windows, macOS and Linux, Apache 2.0 | Keys do not go to a window in the background. Drag, hover and typing into a Chromium field that has text need the real input. It does not read a minimized window |
| `winapp ui` of Microsoft        | Many commands, a queue for several agents, MIT                                      | A click, a key and also a normal screenshot take the desktop for themselves                                                                                       |
| Cua Driver 0.88 of Cua          | Input in the background on Windows, macOS and Linux, MIT                            | Its command line takes the name of a function and JSON. 5 of the 49 versions after ours have breaking changes                                                     |
| Our fork of Cua Driver, 0.73.6  | All of Cua, and the additions below                                                 | The same command line. 611 commits of the driver in the original are not in our fork                                                                              |

Our fork already has what is difficult on Windows:

- Clicks, drags, keys and text go to windows in the background: Win32, Chromium, Electron, Unity, GTK and Godot.
- If a program needs the real pointer, as WPF does, the driver takes the foreground for a short time and gives it back to the person.
- Two agents do not mix their input. A window can belong to one agent.
- Three presses of Escape stop the agent.
- It reads minimized windows.

### A test on real windows

We read the same windows on the laptop of the user on 2026-12-29, once with each program. Nothing was clicked. The size is that of the complete answer.

| Window            | `agent-desktop`             | Our driver, as a running service    |
| ----------------- | --------------------------- | ----------------------------------- |
| Explorer          | 0.8 s, 28 KB, 109 elements  | 0.4 s, 12 KB, 110 elements          |
| Circus (Electron) | 2.3 s, 3 KB, **9 elements** | 0.3 s, 26 KB, 202 elements          |
| Firefox           | 3.2 s, 80 KB, 374 elements  | 0.7 s, 20 KB, 249 elements, limited |
| Chrome            | 3.3 s, 21 KB, 80 elements   | 0.3 s, 23 KB, 215 elements, limited |

- `agent-desktop` said that its 9 elements of Circus are complete. A second try gave the same 9.
- The two programs do not count elements in the same way, and our driver stops at a limit. So compare the counts only roughly.
- The driver had a short start before this test, which the times do not contain.

**Conclusion:** we keep our driver as the engine and take the form of `agent-browser` and `agent-desktop`. If `agent-desktop` later gets good input in the background on Windows, we can replace the engine and agents see no difference.

## The parts

```text
any agent: Pi, Claude Code, Codex
   |  bash
   |-- agent-browser     web pages            not changed by us
   '-- desktop-axi       windows of programs   ours, small
          |
          '-- cua-driver    our fork: reads, captures, presses
```

- **`desktop-axi` is a separate program,** not new code in the fork. Each line in the fork can conflict with an update of the original. The fork already differs in 239 files of the driver.
- It starts the driver in the background at the first call and stops it when nobody uses it. `agent-browser` does the same with its browser.
- Each agent gets its own driver process, as today. Then the ownership of a window, the stop with Escape and the shared lock for input need no change.
- The program knows the agent from its environment, such as the terminal ID of `circus`. The agent does not start or end a session.
- **We do not fork `agent-browser`.** It won our measurement without a change. A fork costs work with each update.

## The commands

The words and the form of a reference are those of `agent-browser`. A model that knows one knows the other.

```bash
desktop-axi                              # the open windows, and what to do next
desktop-axi open notepad                 # start a program and print its window
desktop-axi snapshot notepad             # the elements with references
desktop-axi click @e5
desktop-axi fill @e3 "Hello"
desktop-axi press notepad Control+s
desktop-axi wait notepad --text "Saved"
desktop-axi screenshot notepad shot.png
desktop-axi close notepad
```

For places without elements, such as a canvas, a game or a drawing, a point is a pixel in the last screenshot of the window:

```bash
desktop-axi click unity 412,300
desktop-axi drag paint 100,100 300,250
desktop-axi scroll blender 640,400 down
```

Rules:

- A window has a short name from the list, such as `w3`. A part of the title or the name of the program also works if only one window matches. If more windows match, the error lists them.
- A reference contains its window. The program never gives the same reference to a different element. An old one gives an error at once: "`@e5` is gone. Run `desktop-axi snapshot notepad`".
- An action prints one line, as `edit` does: `clicked button "Save" in Notepad`. A second line comes only when something opened or closed, such as a new dialog. No pictures and no list of changes.
- If the program does not know whether an action worked, it says so.
- `--json` gives all commands as data for scripts.
- `desktop-axi --help` is the complete guide. No skill is necessary.

These commands and options came during the work on it:

- `text @e5` prints the complete text of an element, because a snapshot shortens long texts.
- `menu WINDOW "File > Save as"` selects from the menu bar in one step. A menu closes easily between two commands.
- `--real` uses the real mouse and keyboard at once, for programs that take background input without an effect. The answer of an action names it when Windows did not confirm the action.
- `screenshot --full` gives every pixel, to read small text.
- `resume` lets the agent work again after the person stopped it with Escape.

## The mouse

The agent needs it: 76 of 235 clicks, all scrolls and all drags were on a point. These places have no elements.

But the agent does not select the kind of input. `click` does this, and the program tries it in this order:

1. The action of the element through Windows, without a pointer.
2. A click that goes only to this window, in the background. The pointer of the person does not move.
3. The real pointer, for a short time. Then the person gets the foreground back.

The program goes to the next way only when Windows or the driver refused the one before and sent nothing. It never repeats a click that possibly worked. The answer names the third way, because the person sees it.

There is no command for the raw pointer of the desktop. This is what `SendInput` alone gives, and it hits the wrong window when the person moves something.

## Pictures and other information in one script

The IDE needs no special support. A picture is a file, and an answer is text or JSON. So the agent combines them with ordinary JavaScript:

```js
await bash("desktop-axi screenshot unity game.png");
image(await read("game.png"));
```

A web page and a program at the same time:

```js
await Promise.all([
  bash("agent-browser screenshot page.png"),
  bash("desktop-axi screenshot figma design.png"),
]);
image(await read("page.png"));
image(await read("design.png"));
```

An agent without Codemode runs the same command and opens the PNG file with its own tool.

The program makes the picture small enough that the model gets it without a second change of its size. So a point that the model sees is the point that the program presses.

## Web pages in a program

- A page in a browser: `agent-browser`. For the logins of the person, `agent-browser --profile` starts Chrome with a copy of the profile.
- The window of the browser itself, and pages in the open browser of the person: `desktop-axi`. The driver reads their elements through Windows, see the test above.
- An Electron program that the agent starts with a port for debugging: `agent-browser connect`.

## What we keep, and what goes away

| Today                                                     | Later                                                                                      |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Marks of the agent on the desktop, list of active agents  | Stays. The driver draws it                                                                 |
| Stop with Escape, foreground back to the person           | Stays, always on                                                                           |
| Own window for an agent                                   | Automatic with the first action in a window. It ends when the agent ends or stops for long |
| Windows on another machine                                | Stays, with `--machine HOST`                                                               |
| Record a window                                           | Stays as `desktop-axi record`                                                              |
| Browser pages, tabs, JavaScript, downloads                | `agent-browser`                                                                            |
| Bridge to the browser of VS Code                          | Goes away                                                                                  |
| Addresses `computer:`, views, viewports, names of windows | Go away                                                                                    |
| OCR, regions of icons                                     | Go away. The model reads the picture                                                       |
| Isolated sessions and Windows Sandbox                     | Go away. An agent can use the `wsb` command of Windows                                     |
| Timed input for games                                     | Goes away. An agent can write a script                                                     |
| Clipboard, files on the machine                           | Ordinary commands                                                                          |
| Display in Pi and settings                                | Go away. The chat shows the command and the picture                                        |
| Safe mode                                                 | Goes away. Three presses of Escape stop the agent                                          |

## Circus and other agents

- Circus brings both programs and puts them into `PATH` of each terminal. All agents of Circus then have them without an install.
- One sentence in the text that Circus gives to each agent names them. A model cannot know the name `desktop-axi`.
- Pi Agent IDE does not depend on these programs and does not name them, see [Browser](browser.md#what-belongs-where). The user decided this on 2026-12-29.
- People who use Pi without Circus install `pi-agent-computer-use`, which brings both programs. With Circus, they disable this extension: it does not look for Circus. Other people install `desktop-axi` with `npm install --global`.
- The first version supports Windows, and WSL on Windows. The original of Cua Driver also supports macOS and Linux, so the same commands can work there later. We have not tried this.

## Steps

1. The program with all commands of this document. Done.
2. A check with three models without a guide. Done, see [The check with models](#the-check-with-models).
3. Delivery with Pi Agent IDE 2.0. Done.
4. Delivery with Circus. Done.
5. Delivery with `pi-agent-computer-use` 1.0. The change is merged, and the release on npm is open.
6. Update the fork to the present version of Cua Driver.

## The check with models

On 2026-12-29, three models worked with the program in an isolated `bash` on a real Windows desktop. They got one sentence: the program `desktop-axi` controls windows of Windows programs. Each cell shows one run.

| Task                                                            | claude-haiku-5-5 | gpt-6.2-sol    | deepseek-v4.1-flash |
| --------------------------------------------------------------- | ---------------- | -------------- | ------------------- |
| Calculator: `1234 * 5678 - 99`                                  | 31 s, $0.0023    | 39 s, $0.0130  | 37 s, $0.0011       |
| Paint: draw a house, save it as PNG, close Paint                | 70 s, $0.0056    | 290 s, $0.1212 | 295 s, $0.0122      |
| Windows Forms: text, check box, list item out of view, question | 30 s, $0.0020    | 23 s, $0.0117  | 28 s, $0.0012       |

All results were correct. Each model read `desktop-axi --help` first and needed no other text, so there is no guide. The runs found three defects of the program, and all three are repaired. Our own check of the form found two defects of the driver, which are repaired too: a button under another window did not react, and a list did not select an item out of view.

## Risks

- A driver process for each agent uses memory: 17 MB of private memory after a list of windows. We have not measured it after long work. The process ends after 30 minutes without a command.
- The first command downloads 159 MB. On the laptop this took 16 s.
- A call from WSL starts a Windows program. In the test, one call took 0.15 to 0.7 s.
- The files of our driver are not signed. A machine with Smart App Control can refuse them. The same is true for `agent-desktop`.
- The third way of a click takes the foreground. A person who types at this moment can notice it.
