# Coverage: the new tools and the old ones

Status: check of 2026-12-28. It compares the design in this folder with the tools on `develop`. The new form of `bash`, `tmux` and `read` does not exist yet, so this document compares a design with working code. The capability matrix of step 7 must prove it.

The numbers are direct calls of 7 days in 385 sessions. Calls inside scripts are extra, and we count them only where the table says so.

## The same work in another form

| Work today                                        | Calls                           | New form                                                                                               | Checked                                                                                         |
| ------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Read a file, a part or several files              | 10,465                          | `read`, `slice`, `Promise.all`                                                                         | Parts of a file, see [Read](read.md#measured)                                                   |
| Look at an image, also over SSH                   | 1,386                           | `image(await read("a.png"))`                                                                           | Three models, see [Images](#images-need-one-more-rule)                                          |
| Copy between machines                             | 222                             | `scp` in `bash`                                                                                        | A binary file to Linux, to Windows and back, and from Windows to a VPS. All bytes were the same |
| Delete, copy and move whole files                 | 783, and about 1,200 in scripts | `rm`, `cp`, `mv`, `git mv`                                                                             | Delete is weaker, see below                                                                     |
| Format a file and show new problems after an edit | Each edit                       | `edit` does it already                                                                                 | A new TypeScript file was formatted                                                             |
| `jq` views                                        | 264                             | `jq` or `JSON.parse`                                                                                   | `jq` is on all machines of the user                                                             |
| Web page                                          | 402                             | `read`                                                                                                 | Not in the new form                                                                             |
| Guides and documents, `docs:`                     | 272                             | `read`                                                                                                 | Not in the new form                                                                             |
| Sound and video                                   | 174 `listen`, 135 `watch`       | The media extension keeps its own tools. The model calls them directly, and a script can call them too | `watch` as a direct call, with two models. `listen` and calls from a script not checked         |
| Save a picture of a tool                          | 31                              | The command writes the file                                                                            | Not checked                                                                                     |

Search, terminals, debuggers, SSH, symbols and services have their own documents.

## Weaker than today

| Work                                | What changes                                                                                                                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protection of a delete              | `delete` refuses protected paths, such as the root of a project, and can ask the user before it removes a folder outside Git. `rm` in `bash` does neither. Agents can already use `rm` today, and the user has switched the questions off |
| Hooks for a delete                  | `connectBeforeDeleteHook` and `connectAfterDeleteHook` never see `rm`. They go away with the tool. This is a change of the public API                                                                                                     |
| Hooks for reads and edits           | They stay for `read` and `edit`. They do not see `cat`, `sed` or `rg`. This is true today too, but more work now goes through `bash`                                                                                                      |
| Changes by a command                | A file that `sed` or `ast-grep` changes gets no format, no new problems and no diff for the user. This is true today too                                                                                                                  |
| Information about a video in `read` | The media extension adds it through the converters of `read`, which go away. `ffprobe` or `watch` gives it                                                                                                                                |
| Problems of a file without an edit  | 143 calls of `diagnostics`. The agent runs the compiler or the linter of the project                                                                                                                                                      |

## Removed on purpose

`undo`, `diff`, `index_change`, `debug`, anchors, result ids, views, frames of a terminal over time, PDF inside `read`, and the questions before dangerous actions in Linear and GitHub. Each has its reason in the other documents.

## Images need one more rule

This gap was in no document. The design says that only `text()`, `image()` and `return` show something. In our test, claude-haiku-5-5 and deepseek-v4.1-flash mostly wrote `return await read("out.png")` or `text(img)` and not `image(img)`.

Today they still see the image, because `read` always adds it to the result. But the result then also contains the image as about 10,000 characters of base64. In the new form, only the base64 would remain, and the model would see nothing.

Solution: `read` returns an image that shows itself. Its method `toJSON` calls `image()` and returns a short text. JavaScript calls this method each time a value becomes JSON, so we change nothing in Pi. Our functions already come into the script in the same way.

```js
return await read("out.png"); // [image out.png, shown], and the image itself
```

We checked these forms in the sandbox on 2026-12-28: `return img`, `return [img]`, `text({ out, img })`, `console.log(img)`, `JSON.stringify(img).slice(0, 60)` and `${img}`. Each one showed the image and a short text. `image(img)` works as before, and `img.data` still gives the bytes.

Then three models did the tasks from [attach](#attach). In both variants `read` added no image by itself:

| Variant                | Correct | Scripts for 9 tasks | Base64 in the context                   |
| ---------------------- | ------- | ------------------- | --------------------------------------- |
| The image shows itself | 9 of 9  | 20                  | None                                    |
| An ordinary object     | 9 of 9  | 35                  | About 96,000 characters, in 6 of 9 runs |

Without the solution, two runs never saw the image and worked around it with Pillow and `tesseract`. This is possible only for simple pictures.

Limits: a copy with `{ ...img }` loses the method. A script that prints an image and also gives it to `image()` can show it twice. We did not test these two cases with models.

## attach

LPT-3223 plans a command `attach` for `bash`. `attach FILE` and `COMMAND | attach` put a picture, a video, sound or any file into the result.

The reason for the task was a separate step: the agent had to save a file and then call `read`. In Codemode this step is one more line in the same script:

```js
await bash("python3 plot.py out.png");
image(await read("out.png"));
```

We tested three models on 2026-12-28, one run for each case. The tasks were a picture from a script, a PNG on stdout, and a number at two times of a video. The answers were visible only in the pixels. `attach` was a prototype, and one sentence in the system prompt described it.

| Variant                   | Correct | Scripts for all 9 tasks |
| ------------------------- | ------- | ----------------------- |
| Only `bash` and `read`    | 9 of 9  | 29                      |
| With `attach`             | 9 of 9  | 16                      |
| With `watch` and `listen` | 9 of 9  | 17                      |

- One run of deepseek-v4.1-flash with the video needed 11 scripts without help. Without the video, the numbers are 14, 9 and 13.
- The models used `attach` in 5 of 9 runs, although the prompt described it. claude-haiku-5-5 always used it. In the other four runs the models saved a file and used `read`.
- For the video, no model gave it to `attach`. They cut two frames with `ffmpeg`. With the media extension, two of three called `watch` directly.

Proposal: do not build `attach` now.

- `read` and `image()` already show pictures in the same script, and `watch` and `listen` already show video and sound. `attach` only saves a script in some cases.
- It needs a program on each machine, and we install nothing over SSH. It also needs its own rules for PowerShell, background commands and parallel calls.
- It is a second way to show content, and models do not know its name.

What we take from the task:

- `read` finds the type of a file from its content and not from its name.
- For a file that it cannot show, `read` names the type and the size. For video and sound it also names `watch` and `listen`, if they exist.
- `watch` and `listen` stay in the media extension. For a file on another machine, the agent uses `scp` first, as today.

If we build it later, a small form is possible: the command only prints the path in a mark that the terminal understands, and Pi opens the file as `read` does. This needs no transfer of the content through the terminal. It is an idea, not tested.
