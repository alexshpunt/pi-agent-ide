/** Human-facing module identity, separate from stable configuration IDs. */
export const moduleLabels = {
  "ide.core": [
    "IDE services",
    "Shared services used by language, formatting and diagnostic modules.",
  ],
  "ide.tips": ["Getting started tips", "Show contextual guidance while setting up a project."],
  "ide.documentation": [
    "Progressive agent documentation",
    "Expose packaged guides and attach them on first relevant tool use.",
  ],
  "ide.doctor": ["Setup doctor", "Check external tools and help configure project support."],
  "ide.languages": ["Language setup", "Discover languages and their recommended toolchains."],
  "ide.processes": [
    "Agent IDE processes",
    "Show active terminal and debugger sessions in one shared process surface.",
  ],
  "ide.debugger": [
    "Debugger sessions",
    "Debug local programs through addressable DAP sessions and anchored breakpoints.",
  ],
  "ide.terminal": [
    "Terminal sessions",
    "Run and manage local interactive and background terminal processes.",
  ],
  "read.core": ["Read tools", "Read sources through the configured readers and views."],
  "read.filesystem": ["Local files", "Resolve files and folders from the local filesystem."],
  "read.ssh": ["SSH files", "Read and edit configured SSH file sources through existing tools."],
  "read.filesystem.jq": ["JSON queries", "Query local JSON files through jq read views."],
  "read.filesystem.image": ["Local images", "Read local images as visual content."],
  "read.filesystem.pdf": ["Local PDFs", "Extract readable content from local PDF documents."],
  "read.filesystem.media": [
    "Media metadata",
    "Return audio and video metadata and point to listen and watch.",
  ],
  "read.filesystem.text": ["Local text", "Read local text files with their source coordinates."],
  "read.web": ["Web sources", "Read remote sources over HTTP and HTTPS."],
  "read.web.html": ["Web pages", "Extract readable content from HTML pages."],
  "read.web.image": ["Web images", "Read remote images as visual content."],
  "read.web.pdf": ["Web PDFs", "Extract text from remote PDF documents."],
  "read.web.text": ["Web text", "Read remote plain-text sources."],
  "search.core": ["Search tools", "Run searches through the configured search providers."],
  "search.text": ["Text search", "Find text and files and register reusable search selections."],
  "search.semantic": [
    "Optional semantic search",
    "Search indexed project code by meaning using the selected engine.",
  ],
  "editor.core": [
    "Editing tools",
    "Make guarded text and whole-file changes, directly or through native Codemode.",
  ],
  "editor.renderer": ["Edit previews", "Display changes in the shared colored diff panels."],
  "editor.anchor.constant": [
    "File boundary selectors",
    "Use begin and end to select file boundaries.",
  ],
  "editor.anchor.line-hash": [
    "Line anchors",
    "Select lines by content-derived anchors that stay valid while other lines change.",
  ],
  "editor.anchor.exact": ["Exact text selectors", "Locate edit ranges using unique source text."],
  "editor.stale-anchor": [
    "Stale selection recovery",
    "Provide recovery guidance when an edit selection is outdated.",
  ],
  "ide.ast": [
    "Structural code support",
    "Read code outlines and search or edit exact syntax-tree nodes.",
  ],
  "ide.formatter": ["Code formatting", "Run configured formatters after edits."],
  "ide.lint": ["Lint checks", "Run configured linters and collect their findings."],
  "ide.changes": ["Git changes", "Inspect and manage uncommitted changes and undo history."],
  "ide.lsp": [
    "Language servers",
    "Resolve symbols, rename references and collect language-server diagnostics.",
  ],
  "ide.diagnostics": [
    "Diagnostic views",
    "Show diagnostic findings through read views and sources.",
  ],
  "ide.media": [
    "Audio and video input",
    "Listen to audio and watch video through routes that support media tool results.",
  ],
} as const;
