# Programs that the agent expects

Status: **Decided** on 2026-12-28. Nothing here is implemented.

## Principle

We remove our own tools and rely on commands that models know. These commands must therefore exist. When a person installs Pi Agent IDE or one of its extensions, the programs for the expected work come with it.

## Decision

- **Small programs are in the package:** `rg`, `ast-grep` and the browser command, see [Search](search.md) and [Browser](browser.md).
- **The other programs are installed at the first start,** in the background and without a question. The person sees what is installed. The work does not wait for it.
- We first look for the program on the machine and install only what is missing. It goes into our own folder, without administrator rights. The engines of `/semantic-index` use such a folder today.
- Programs of the person have priority: our folder is at the end of `PATH`. Only `rg` and `ast-grep` are at the start, because the version matters there.
- Each extension names the programs that it needs. `pi-agent-doctor` already checks the environment. It must also install.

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

## Sizes and sources

Download for each program with everything that it needs, from conda-forge:

| Program     | Linux x64 | macOS arm64 | Windows x64 |
| ----------- | --------- | ----------- | ----------- |
| `ffmpeg`    | 167 MB    | 52 MB       | 106 MB      |
| PDF         | 59 MB     | 43 MB       | 54 MB       |
| ImageMagick | 171 MB    | 129 MB      | 128 MB      |
| `tesseract` | 220 MB    | 199 MB      | 217 MB      |

A build of `ffmpeg` in one file for Linux has 29 MB.

We do not put `ffmpeg` into the npm package. The npm packages with `ffmpeg` are old or download it with an install script. Its license is GPL, and ours is MIT.

## Open for the implementation

- The source for each system: conda-forge gives all programs in one way, and builds in one file are smaller. Each download needs a fixed version and a checksum.
- How the agent gets Python with Pillow without a change to the Python of the person.
- **Decided** on 2026-12-28: we install nothing on a machine over SSH, as today. See [Terminals](terminals.md#the-same-work-on-another-machine).
