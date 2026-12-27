# Read: give the data, not instructions

Status: the principle is the direction of the `modern-axi` experiment. `read(path)` without `offset` and `limit` is decided. The rest of the contract and the values are a proposal. Nothing here is implemented.

## Principle

We do not tell the agent what to do with data. We give it a way to get the data.

The agent reads something, and from then on it has an ordinary JavaScript value. It can cut it, change it, compare it, pass it on or show it. Models know how to do that, so it needs no parameters, no views and no guide.

Our part is the codec: decode a source into the most natural JavaScript value, and encode it back when something is written.

## Contract

```js
const text = await read("src/api.ts");
const part = await read("src/api.ts", (text) => text.split("\n").slice(99, 150).join("\n"));
const same = await read(["a.json", "b.json"], ([a, b]) => a === b);
```

- `read(source)` returns the value. The optional function receives the same value, and `read` returns its result.
- For a text file, the value is the exact text that `edit` gives to its function. One function therefore works in both: `read(path, change)` previews the change and `edit(path, change)` writes it.
- Reading shows nothing by itself. Only what the script returns or passes to `text()` or `image()` enters the context of the model.
- A source that does not exist is an error. `edit` gives an empty text there, because that is how a file is created; for `read`, an empty text would hide a wrong path.
- The value is complete. If it cannot be, `read` fails and says why. It never shortens the data silently.

**Decided** on 2026-12-27: `read` always returns the whole text. It has no `offset` and no `limit`. A part of a file is ordinary JavaScript.

## Values

Use a structure of JavaScript or of the web platform when one exists, so that the model already knows its fields.

| Source                        | Value                                                                 |
| ----------------------------- | --------------------------------------------------------------------- |
| Text file, also over SSH; URL | string                                                                |
| Image                         | the shape of `ImageData`: `width`, `height`, `data` with RGBA pixels  |
| PDF                           | array of pages, each with its text and its image (shape not designed) |
| Directory                     | array of names                                                        |
| Any other file                | `Uint8Array`                                                          |

JSON stays a string, as in `edit`. `JSON.parse` is shorter than a rule about when we parse.

Example: look at one part of a screenshot. The rest of the image never reaches the model.

```js
const { width, data } = await read("screen.png");
const [x, y, w, h] = [1200, 80, 400, 300];
const part = new Uint8ClampedArray(w * h * 4);
for (let row = 0; row < h; row++) {
  const start = ((y + row) * width + x) * 4;
  part.set(data.subarray(start, start + w * 4), row * w * 4);
}
image({ width: w, height: h, data: part });
```

A format with both a decoder and an encoder also works in `edit`: the function gets an image and returns an image. PDF has only a decoder.

## What this replaces

- `offset`, `limit` and `jq:` become JavaScript.
- `anchors`, result ids and the references in results serve the old editing tools. `edit` does not use them.
- The return type of `read`, today a union of text, bytes, entries, image, images and an array of these, becomes one value for each kind of source.
- On `develop`, `read` of an image inside a script also puts the image into the context, although the script did not ask to show it. This breaks the principle.

`search` stays a separate tool. It finds text without moving every file into the sandbox.

## Measured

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

Splitting 20 MB into lines inside the sandbox takes 0.2 s, so the time goes to the way into the sandbox. The current `read` also prepares data for the old editing tools. We did not measure how much of the time this takes. Files over SSH are not measured.

**Errors.** When `read` failed on a large binary file, about 50 KB of its content came into the context, although the script printed nothing. A failed call must throw a short error.

**Pixels.** In the Codemode sandbox (QuickJS, 256 MB for each script), with generated pixels:

| Image       | RGBA    | Visit every pixel | Cut 400 × 300 |
| ----------- | ------- | ----------------- | ------------- |
| 1400 × 750  | 4.2 MB  | 189 ms            | 2 ms          |
| 3840 × 2160 | 33.2 MB | 1,320 ms          | 1 ms          |

Cutting is cheap. Work on every pixel of a large image is slow, and a command such as ImageMagick is better for it.

## Open questions

1. **Moving pixels into the sandbox.** Not measured. The sandbox has no `ImageData`, `OffscreenCanvas` or image decoder, so the host must decode and pass the bytes. If 33 MB is too slow, the value needs lazy pixels.
2. **Showing pixels.** `image()` of Pi accepts encoded images only. Our side must encode the `ImageData` shape.
3. **Writing the cut by hand.** The loop above is seven lines. Measure whether models write it correctly before adding any helper.
4. **PDF pages.** Rendering every page in advance is expensive. The image of a page probably has to be asynchronous.
5. **Large text.** Files of several megabytes are slow, see above. Measure `read` again without the preparation for the old tools. Decide what happens when a file does not fit into the memory of the sandbox.
6. **Windows.** They have state besides their text. A command that saves an image and prints its path can replace them.

**Decided** on 2026-12-27: `read` has no terminals, see [Terminals](terminals.md). Linear and GitHub become commands for `bash`.
