# Architecture

Pi Agent IDE is an umbrella package around several independent Pi extensions and libraries. The package provides a ready-to-use default setup without turning those components into one tightly coupled implementation.

## One Pi extension, separate modules

The npm package exposes one Pi entrypoint:

```text
src/pi-agent-ide.ts
```

That entrypoint reads the user configuration and registers the enabled built-ins in a stable order. Pi sees one extension, so installation and configuration stay manageable.

The built-ins still have separate entrypoints, package manifests, tests, and public contracts. During development they can be loaded independently with the modular profile. A failure in modular mode is isolated to that Pi extension; a failure while the composite entrypoint is loading prevents the umbrella extension from loading.

The internal packages are bundled inside the umbrella tarball and are not published as separate registry packages. External extensions use public `pi-agent-ide/api/...` exports, which forward to the same bundled protocol implementations used by the built-ins.

## Main layers

```text
Pi Agent IDE
├── Resource and text libraries
├── read core
│   └── Resource resolvers and content converters
├── text-editor core
│   └── writable Resources, guards, and renderers
├── terminal sessions
├── IDE core
│   └── LSP, formatter and lint plugins
└── startup-tip core
    └── passive, provider-owned TUI tips
```

The cores do not import concrete plugins to discover behavior. Plugins connect through public protocols.

The functions of the agent, such as `read` and `edit`, are ordinary Pi tools that only Codemode shows. A part of `edit` and `read` runs inside the sandbox of the script, because the functions of the script cannot leave it.

## The library and its host

The logic of the IDE moves step by step into `packages/agent-ide-axi`, so that a program without Pi can run it too. The library and the packages below it do not import `@earendil-works/pi-coding-agent` or `@earendil-works/pi-tui`; the linter refuses such an import. They get a `Host` from `packages/agent-ide-host` instead. The `ExtensionAPI` of Pi satisfies this interface without an adapter.

`src/api` keeps the public `pi-agent-ide/api/...` modules. A module whose logic moved only forwards to the library. Code that draws, settings panels and commands of Pi stay in `src`: `src/plugins` adds the look of the tools `bash`, `tmux` and `lsp` and the panel of the processes. The code review stays there too, because it needs the models of Pi, and so does the search by meaning with its command `/semantic-index`. `src/programs` only shows the installation of programs, which the library does.

The text editor (`packages/pi-agent-text-editor`) and the reading (`packages/pi-agent-read`, `-filesystem`, `-web`, `-image`) are packages of their own below the library. `src/extensions` registers them in Pi and adds what they do not have: the look of a tool (`drawing.ts`) and the image tools of Pi (`src/images`).

## Resources

A Resource gives a source an identity and optional read or write operations. Files, URLs and texts of services use the same basic contract.

Read and write capabilities are explicit. The read core and text-editor core own separate resolver registries. A source that is safe to display is therefore not automatically available to mutation tools.

Shared Resource contracts live under `packages/pi-agent-resource`.

## Plugin protocols

The umbrella exposes these main extension protocols:

| Protocol package        | Contributions                                                    |
| ----------------------- | ---------------------------------------------------------------- |
| `pi-agent-read`         | Resource resolvers, guards and observers of reads                |
| `pi-agent-text-editor`  | Writable resolvers, guards, renderers, edit listeners            |
| `pi-agent-ide`          | Formatter, compiler, linter, and other toolchain implementations |
| `pi-agent-ide/api/tips` | Provider-owned passive startup tips                              |

Each protocol contribution declares a protocol name, API version, and stable ID. Contributions are validated before they become active; protocols that need setup expose it through their own contract.

The core and plugin may load in either order. They exchange readiness and registration messages through Pi's shared event bus, then use direct in-memory APIs after registration. This lets an external Pi extension connect even though the built-in package is loaded through one composite entrypoint.

## Doctor contributions

Doctor is an independent protocol, not a central list of tool knowledge. Each extension owns and registers its own checks and recipes:

- the language plugin contributes language detection;
- formatter, lint, and LSP contribute their own catalogs, lightweight effective-selection inspections, and full config checks;
- browser reads contribute an optional full runtime check, not a startup setup action;
- external extensions can contribute through `pi-agent-doctor`.

The doctor core only aggregates contributions, runs them, and presents the result. It never imports concrete plugins or assumes their IDs. Lightweight setup inspections decide whether actionable startup guidance exists without launching project tools. Full checks remain behind `/agent-ide-doctor`. Disabling a plugin removes its checks, setup inspections, and recipes. Human-facing catalog pages are generated from the same plugin-owned data.

## Toolchain feedback

IDE plugins contribute formatters, compilers, and linters through the IDE protocol. Text-editor hooks use those contributions after a mutation has been prepared or applied.

This keeps mutation mechanics separate from language servers, formatter discovery, and repository-specific checks.

## Built-in selection

`src/composite/builtin-extensions.ts` is the built-in registry. Every entry has:

- a stable configuration ID;
- dependency IDs;
- its independent registration function.

The loader enables everything by default. When a core is disabled, built-ins that depend on it are disabled as well. External extensions are not controlled by this registry.

See [configuration](./configuration.md) for the user-facing settings.

## Development boundary

The composite entrypoint is a packaging and loading boundary, not permission to introduce hidden coupling between modules. New behavior should normally:

1. implement the smallest relevant public contract;
2. connect through the owning protocol;
3. keep source-specific logic outside the core;
4. include executable behavior coverage near that component.

See [writing extensions](./extensions.md) for practical examples and [development](./development.md) for the two loading modes.
