# Read: give the data, not instructions

Status: implemented for scripts as `read(source, { filter, map })` on 2026-12-28. The old form `tools.read({ ... })` with `views`, `offset` and `limit` stays until step 5 of the [plan](plan.md).

## Principle

We do not tell the agent what to do with data. We give it a way to get the data.

The agent reads something, and from then on it has an ordinary JavaScript value. It can cut it, change it, compare it, pass it on or show it. Models know how to do that, so it needs no parameters, no views and no guide.

Our part is the codec: decode a source into the most natural JavaScript value, and encode it back when something is written.

## Contract

```js
const text = await read("src/api.ts");
const errors = await read("big.log", {
  filter: (line) => line.includes("ERROR"),
  map: (line, i) => `${i + 1}: ${line}`,
});
```

- `read(source)` returns the whole value.
- `read(source, { filter, map })` goes through the elements of the source and returns an array. `filter` selects elements and `map` makes the result from each selected element. Both are optional.
- For a text file, the value is the exact text that `edit` gives to its function. `text(change(await read(path)))` therefore previews what `edit(path, change)` writes.
- Reading shows nothing by itself. Only what the script returns or passes to `text()` or `image()` enters the context of the model.
- A source that does not exist is an error, see [Errors](#errors). The same holds for `edit`. Only `write` creates a file.
- The value is complete. If it cannot be, `read` fails and says why. It never shortens the data silently.

**Decided** on 2026-12-27: `read(path)` returns the whole text. It has no `offset` and no `limit`. A part of a file is ordinary JavaScript.

## Filter and map

**Decided** on 2026-12-27: `filter` and `map` are fields of one object.

- For text, an element is a line without its line break. A line break at the end of the text starts no further element. For a directory an element is a name.
- Both functions get `(element, index)`. The index counts from 0 in the source, also in `map`, so `map` can show the real line number.
- The functions run next to the data, and only the result comes into the script. Lines 100 to 150 are `filter: (line, i) => i >= 99 && i < 150`.
- "Next to the data" is a worker thread of Pi, for local files and over SSH. We install nothing on the other machine. The thread runs the functions in an empty context without access to Node, and an endless loop ends with the call.
- A function that runs there cannot see the variables of the script. `read` then runs it in the sandbox, over the same elements. The result is the same, and only large files are slower. For a file over 32 MB this is an error that names the variable.
- A text up to 128 KB goes into the sandbox directly, because that is faster than a thread.
- `filter` sees one element. For the lines around a match, use the whole text or read again by index.

## Values

Use a structure of JavaScript or of the web platform when one exists, so that the model already knows its fields.

| Source                                                     | Value                                                 |
| ---------------------------------------------------------- | ----------------------------------------------------- |
| Text file, also over SSH                                   | string                                                |
| Web page                                                   | string with the readable text. `curl` gives the HTML  |
| Address of another extension, such as `task://` or `docs:` | string                                                |
| Image                                                      | an image that `image()` shows                         |
| Directory                                                  | array of names. The name of a directory ends with `/` |
| Any other file                                             | `Uint8Array`                                          |

**Decided** on 2026-12-27: these types, and no `views`.

JSON stays a string, as in `edit`. `JSON.parse` is shorter than a rule about when we parse.

**Decided** on 2026-12-27: `read` returns a complete image for `image()`. The image also shows itself when a script returns or prints it, see [Coverage](coverage.md#images-need-one-more-rule). It does not give pixels and does not cut. A command in `bash` makes the part, and the rest of the image never reaches the model:

```js
await bash("convert screen.png -crop 400x300+1200+80 part.png");
image(await read("part.png"));
```

The agent selects the command: ImageMagick, Pillow or ffmpeg, whichever the machine has.

When `read` makes a large image smaller, it must tell the original size and the scale, as Pi does today. The agent needs them to calculate the position of a part.

We rejected two other ways:

- **Pixels in the shape of `ImageData`.** The cut is a loop of seven lines, and an image of 3840 × 2160 has 33 MB of pixels.
- **An image with the methods of `sharp` in `map`.** It adds a dependency. Its functions could not use variables of the script, because the sandbox has no `sharp`.

## PDF

**Decided** on 2026-12-27: `read` has no support for PDF. The agent uses commands, and it can take one page at a time:

```js
await bash("pdftotext -f 12 -l 12 -layout spec.pdf -");
await bash("pdftoppm -f 12 -l 12 -r 100 -png spec.pdf page");
```

Models do this without instructions, see [Measured](#measured). The machine should have `poppler`. Without it, two of three models installed a Python package into the system once, without a question.

## Errors

**Decided** on 2026-12-27, for all tools: a call that fails throws an ordinary short error at the place of the call.

```js
const code = await read("src/nope.ts"); // Error: src/nope.ts does not exist
```

- The script stops, or it catches the error with `try`.
- A call never returns `null` in place of an error, and the reason does not come after the script.
- The message has no content of the file.
- **Decided** on 2026-12-28: a file that is too large for a script gives such an error at once. The error has the size and names `filter` and `rg`. The limit is 32 MB. No agent needs such a file as a whole: 44 MB of text are about 11 million tokens.

## What this replaces

- `offset`, `limit` and `jq:` become JavaScript.
- `views` goes. Agents used it in 3% of the calls of 7 days. `changes` becomes `git diff`, and problems come after an edit, see [Symbols and problems](symbols.md).
- `anchors`, result ids and the references in results serve the old editing tools. `edit` does not use them.
- The return type of `read`, today a union of text, bytes, entries, image, images and an array of these, becomes one value for each kind of source.
- On `develop`, `read` of an image inside a script also puts the image into the context, although the script did not ask to show it. This breaks the principle.

`search` and `file_search` go away. `rg` in `bash` finds text without moving every file into the sandbox, see [Search](search.md).

## Measured

**The new `read`** on 2026-12-28, one run for each case on a laptop:

| Case                                               | Time         |
| -------------------------------------------------- | ------------ |
| Whole text of 2 MB                                 | 0.1 s        |
| Whole text of 8 MB                                 | 0.4 s        |
| Whole text of 20 to 32 MB                          | 1 to 2 s     |
| `filter` over 68 MB with 3 million lines           | 0.8 s        |
| `filter` with a variable of the script, over 20 MB | 3.6 s        |
| Small file over SSH, on Linux and on Windows       | 20 to 40 ms  |
| Whole text of 2.3 MB over SSH                      | 2 s          |
| `filter` over 2.3 MB over SSH                      | 1.1 to 1.4 s |

The measurements below are older than the implementation.

**Parts of a file.** Three models wrote scripts for a file of 400 lines, three times for each task. We ran the scripts and compared the lines that they showed.

| Task                               | JavaScript only | `offset` and `limit` | Both described |
| ---------------------------------- | --------------- | -------------------- | -------------- |
| Lines 100 to 150                   | 9 of 9          | 9 of 9               | 9 of 9         |
| Line 212 with 5 lines on each side | 9 of 9          | 9 of 9               | 9 of 9         |
| A function on lines 318 to 341     | 9 of 9          | 9 of 9               | 9 of 9         |
| The last 20 lines                  | 6 of 9          | 7 of 9               | 9 of 9         |

- Every miss showed 19 lines instead of 20, because the file ends with a line break. The parameters do not prevent this: for this task, all scripts used JavaScript in every variant.
- A script has 105 to 152 characters on average with JavaScript, and 79 to 102 with the parameters.

**Whole files.** Time of the current `read` in a script, for local files:

| Size   | Time                      |
| ------ | ------------------------- |
| 10 KB  | 0.2 to 0.4 s              |
| 100 KB | 0.3 to 0.6 s              |
| 400 KB | 0.8 to 1.1 s              |
| 1 MB   | 1.6 to 1.8 s              |
| 5 MB   | 6 to 8 s                  |
| 20 MB  | 25 s, one run             |
| 44 MB  | fails after 30 s, one run |

Splitting 20 MB into lines inside the sandbox takes 0.2 s, so the time goes to the way into the sandbox. The current `read` also prepares data for the old editing tools. We did not measure how much of the time this takes. Files over SSH were not measured then.

**Filter and map.** A prototype sent the source of the functions to a Node process next to the file. The file was a log of 44 MB with 14 matching lines, three runs for each case.

| Case                           | Time         |
| ------------------------------ | ------------ |
| Lines 100 to 150, by index     | 1.0 to 1.3 s |
| Lines with `ERROR`, with `map` | 0.8 to 1.2 s |
| Start Node and do nothing      | 0.9 to 1.5 s |

The pass over the file disappears in the time to start the process. With an outer variable, the function fails with a `ReferenceError`.

In the scripts of 7 days, 173 of 1,834 callbacks on lines use an outer variable. This is 9%.

**PDF and images through commands.** Three models got the standard Pi with `bash` and `read`, and no advice about commands. Each case ran once. The files were simple and made for this test.

| Task                                        | What the models used                         | Correct |
| ------------------------------------------- | -------------------------------------------- | ------- |
| Find a fact in a PDF of 40 pages            | `pdftotext` and `grep`                       | 3 of 3  |
| Read a bar chart on one page                | `pdftoppm`, then `read` of the image         | 3 of 3  |
| Read a scanned invoice                      | `pdftoppm` or `pdfimages`, then `tesseract`  | 3 of 3  |
| Read small text in a 3840 × 2160 screenshot | Pillow to cut and enlarge, then `read`       | 3 of 3  |
| Save one panel of the screenshot            | Pillow, with the exact borders               | 3 of 3  |
| The three PDF tasks without PDF commands    | `pypdf` or `pymupdf` from pip, or own Python | 9 of 9  |

The PDF tasks took 3 to 17 seconds with the commands and 7 to 30 seconds without them.

**Errors.** When `read` failed on a large binary file, about 50 KB of its content came into the context, although the script printed nothing. A failed call must throw a short error.

## Open questions

1. **Pictures.** The picture of a terminal (126 calls in 7 days) comes from a command of `tmux`, see [Terminals](terminals.md). For browser pages (141 calls) we propose a command, see [Browser](browser.md). Windows of other programs stay with the computer use extension.
2. **`budget` of a `herdr:` timeline** (66 calls). Find out whether it only cuts the text or selects the important parts. `slice` replaces only a cut.

**Decided** on 2026-12-27: `read` has no terminals, see [Terminals](terminals.md). Linear and GitHub keep their addresses for text, and their actions are commands for `bash`. Memory keeps its address `memory://` (**Decided** on 2026-12-28).
