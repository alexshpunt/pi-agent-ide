# Linear addresses for Pi Agent IDE

This extension adds the `linear:` protocol to Pi Agent IDE. `read`, `edit` and `write` then work with issues, comments and documents. It uses [`linear-axi`](https://github.com/alexshpunt/linear-axi) and its current account.

| Address                     | Text                                     |
| --------------------------- | ---------------------------------------- |
| `linear:ABC-1`              | The description of an issue              |
| `linear:ABC-1/title`        | The title                                |
| `linear:ABC-1/comments`     | All comments, read-only                  |
| `linear:ABC-1/comments/new` | `write` creates a comment                |
| `linear:document/ID`        | A document                               |
| `linear:?query=words`       | The issues and comments with these words |

`read("linear:")` shows all forms.

## Install

Pi Agent IDE must be installed too. Run `pnpm install` at the repository root, then `pi install ./integrations/linear` and reload Pi. Circus uses the same list of packages.

The extension calls `registerSource` from `pi-agent-ide/api/source`, as [any other extension can](../../docs/extensions.md#texts-behind-addresses). To use your own `linear:` protocol, install your extension in place of this one.
