# Skill usage

This optional Pi extension records reads of loaded skills through Pi Agent IDE's Read hook. Run `pnpm install` at the repository root, add the absolute path to `integrations/skill-usage` to Pi's `packages` in `settings.json`, and reload Pi. Pi Agent IDE must also be loaded. Do not load another copy of this extension at the same time.

Use `/skill-usage [days]` to show reads, sessions, projects and the last read per skill, plus loaded skills not read in the period. The default is 30 days. Records are appended to `skill-usage/reads.jsonl` in Pi's agent directory; existing records use the same format. The log contains local paths, session identifiers and machine names, so treat it as private.
