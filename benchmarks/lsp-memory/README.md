# Language server memory benchmark

Measures what rust-analyzer costs when several worktrees of one large Rust workspace are open in Pi:
peak and steady RSS per server and in total, time to the first symbol search result, and the answers
(workspace symbols and diagnostics) so two settings or two versions of the LSP plugin can be
compared for identical results.

`cli.ts` uses the checkout it lives in: it starts the servers through that checkout's `LspManager`,
`LspSharedServers` and shared server host, in its own socket directory under the temporary
directory, so it never meets another Pi's hosts or servers. It samples `/proc` once a second and
counts only processes whose working directory is inside the given worktrees. Only those processes
are ever stopped. When `MemAvailable` falls below `--stop-available-mb` it kills its own servers and
fails.

Run the scripts with Node's type transformation, because the plugin uses TypeScript parameter
properties:

```bash
# Separate checkouts (worktrees) of one Cargo workspace, here herdr-app.
node="node --experimental-transform-types --disable-warning=ExperimentalWarning"
$node benchmarks/lsp-memory/cli.ts --worktrees /w/herdr-a,/w/herdr-b,/w/herdr-c \
  --variant baseline --out .tmp/lsp-memory/baseline
$node benchmarks/lsp-memory/cli.ts --worktrees ... --variant no-priming \
  --merge '{"cachePriming":{"enable":false}}' --out .tmp/lsp-memory/no-priming
$node benchmarks/lsp-memory/report.ts .tmp/lsp-memory/baseline .tmp/lsp-memory/no-priming
```

- The fixed questions (symbol queries and diagnostic files) are constants at the top of `cli.ts` and
  name items of herdr-app; change them to measure another workspace.
- `--merge` is merged into the built-in `rust-analyzer` `initializationOptions` of the measured
  checkout; `--manager-options` passes extra `LspManager` options of newer checkouts.
- `--root-mode nearest` makes each file use its nearest `Cargo.toml`, as for files outside the
  session's directory, to measure how many servers one workspace starts.
- Run it on a machine that can hold the servers; a large workspace needs several GiB per server.
  Results are written to `result.json` and `samples.json` of `--out`; keep them out of Git.
