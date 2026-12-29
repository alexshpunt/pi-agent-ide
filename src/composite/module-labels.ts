/** Human-facing module identity, separate from stable configuration IDs. */
export const moduleLabels = {
  "ide.core": [
    "IDE services",
    "Shared services used by language, formatting and diagnostic modules.",
  ],
  "ide.tips": ["Getting started tips", "Show contextual guidance while setting up a project."],
  "ide.documentation": [
    "Progressive agent documentation",
    "List packaged guides for the agent and serve them at docs: addresses.",
  ],
  "ide.doctor": ["Setup doctor", "Check external tools and help configure project support."],
  "ide.programs": [
    "Programs for the agent",
    "Install jq, ffmpeg, PDF commands and Python when this machine does not have them.",
  ],
  "ide.languages": ["Language setup", "Discover languages and their recommended toolchains."],
  "ide.github": [
    "GitHub texts",
    "Read, search and edit issues, pull requests and comments at github: addresses with gh.",
  ],
  "ide.linear": [
    "Linear texts",
    "Read, search and edit issues, comments and documents at linear: addresses with linear-axi.",
  ],
  "ide.processes": [
    "Agent IDE processes",
    "Show active terminal sessions in one shared process surface.",
  ],
  "ide.terminal": [
    "Terminal sessions",
    "Run and manage local interactive and background terminal processes.",
  ],
  "read.core": ["Read tools", "Read files, folders and addresses in scripts."],
  "read.filesystem": ["Local files", "Resolve files and folders from the local filesystem."],
  "read.ssh": ["SSH files", "Read and edit configured SSH file sources through existing tools."],
  "read.filesystem.image": ["Local images", "Read local images as visual content."],
  "read.filesystem.text": ["Local text", "Read local text files with their source coordinates."],
  "read.web": ["Web sources", "Read remote sources over HTTP and HTTPS."],
  "read.web.html": ["Web pages", "Extract readable content from HTML pages."],
  "read.web.image": ["Web images", "Read remote images as visual content."],
  "read.web.text": ["Web text", "Read remote plain-text sources."],
  "search.semantic": [
    "Optional semantic search",
    "Search indexed project code by meaning using the selected engine.",
  ],
  "editor.core": ["Editing tools", "Change files and other resources from scripts."],
  "editor.renderer": ["Edit diffs", "Display changes in the shared colored diff panels."],
  "ide.formatter": ["Code formatting", "Run configured formatters after edits."],
  "ide.lint": ["Lint checks", "Run configured linters and collect their findings."],
  "ide.lsp": [
    "Language servers",
    "Resolve symbols, rename references and collect language-server diagnostics.",
  ],
} as const;
