# Programs that the agent expects

Status: **Decided** on 2026-12-28. Implemented in `src/programs` as the module `ide.programs`.

## Principle

We remove our own tools and rely on commands that models know. These commands must therefore exist. When a person installs Pi Agent IDE or one of its extensions, the programs for the expected work come with it.

## Decision

- **Small programs are in the package:** `rg`, `ast-grep` and the browser command, see [Search](search.md) and [Browser](browser.md).
- **The other programs are installed at the first start,** in the background and without a question. The person sees what is installed. The work does not wait for it.
- We first look for the program on the machine and install only what is missing. It goes into our own folder, without administrator rights. The engines of `/semantic-index` use such a folder today.
- Programs of the person have priority: our folder is at the end of `PATH`. Only `rg` and `ast-grep` are at the start, because the version matters there.
- `/agent-ide-doctor` shows for each program if it is on the machine, installed by us or missing.
- We install nothing on a machine over SSH, as today. See [Terminals](terminals.md#the-same-work-on-another-machine).

## Programs

Use in 379 sessions of 7 days on one machine. It had all of these programs except ImageMagick and speech recognition. Some of its Python environments had no Pillow.

| Program                 | Sessions             | Decision                                                 |
| ----------------------- | -------------------- | -------------------------------------------------------- |
| `jq`                    | 36                   | Install                                                  |
| `ffmpeg`, `ffprobe`     | 28                   | Install, for video and audio                             |
| Pillow for Python       | 20, and missing in 9 | Install                                                  |
| `pdftotext`, `pdftoppm` | 2                    | Install, because `read` has nothing for PDF any more     |
| ImageMagick             | 1                    | No. Pillow and `ffmpeg` do the same work                 |
| `tesseract`             | 0                    | No. It has 220 MB, and models see images                 |
| Speech recognition      | 1                    | Only when an extension asks for it. The models are large |

## How it works

- Pi starts at once. The installation runs after the start of a session, only when a person sees it and Pi is not offline. The status line shows the program, and one message shows the result.
- `src/programs/programs.lock.json` has a fixed version and a checksum for each file and each system. We refuse a file with another checksum. `scripts/generate-program-lock.ts` writes this file.
- `jq` is one file of its own GitHub release, because conda-forge has none for Windows. All other programs are packages of conda-forge, and `micromamba` installs them.
- Each version has its own folder in `~/.local/share/pi-agent-ide/programs`. The folder of the commands is in `PATH` before the programs exist, so a running session can use them immediately.
- When several Pi processes start together, only one installs. An interrupted installation starts again at the next start.
- After a failure, the next attempt is one day later. We remove a version that nobody used for 30 days.
- Python comes with Pillow, but only when the machine has no Python. We do not change the Python of the person, and we do not put our own Python beside it. When it had no Pillow, three of three models used `ffmpeg` for the picture.
- Windows and macOS have a `python` command that only offers an installation. In this case our folder is before it.
- A Linux without glibc, such as Alpine, gets no programs.

## Sizes and sources

Download when the machine has none of the programs:

| System      | Download |
| ----------- | -------- |
| Linux x64   | 212 MB   |
| Linux arm64 | 179 MB   |
| macOS arm64 | 125 MB   |
| macOS x64   | 106 MB   |
| Windows x64 | 190 MB   |

On Linux x64 the programs then use 930 MB on the disk. In one run on a Linux machine, `jq` was ready immediately, `ffmpeg` after 9 seconds, the PDF commands after 12 seconds and Python after 17 seconds.

We compared three sources of `ffmpeg` for Linux with 23 ordinary commands:

| Source                    | Correct commands | Missing                                      |
| ------------------------- | ---------------- | -------------------------------------------- |
| conda-forge               | 23               |                                              |
| `ffmpeg-static`, one file | 21               | Text in a picture. It stops at `https` input |
| Shaka Project, one file   | 13               | PNG pictures                                 |

We do not put `ffmpeg` into the npm package. Its license is GPL, and ours is MIT.

## Not built

- "Each extension names the programs that it needs" was a part of the design. No extension needs more than these four programs now. The list is in `src/programs/catalog.ts`.
