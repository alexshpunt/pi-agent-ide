# GitHub addresses for Pi Agent IDE

This extension adds the `github:` protocol to Pi Agent IDE. `read`, `edit` and `write` then work with issues, pull requests and comments. It uses [`gh`](https://cli.github.com) and its current account.

| Address                                    | Text                                          |
| ------------------------------------------ | --------------------------------------------- |
| `github:owner/repo/issues/12`              | The description of an issue or a pull request |
| `github:owner/repo/issues/12/title`        | The title                                     |
| `github:owner/repo/issues/12/comments`     | All comments and reviews, read-only           |
| `github:owner/repo/issues/12/comments/new` | `write` creates a comment                     |
| `github:owner/repo?query=words`            | The issues and pull requests with these words |

`read("github:")` shows all forms.

## Install

Pi Agent IDE must be installed too. Run `pnpm install` at the repository root, then `pi install ./integrations/github` and reload Pi. Circus uses the same list of packages.

The extension calls `registerSource` from `pi-agent-ide/api/source`, as [any other extension can](../../docs/extensions.md#texts-behind-addresses). To use your own `github:` protocol, install your extension in place of this one.
