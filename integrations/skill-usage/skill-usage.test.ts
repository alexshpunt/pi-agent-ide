import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "vitest";
import {
  formatSkillUsage,
  skillIndex,
  summarizeSkillReads,
  type SkillReadRecord,
} from "./skill-usage-records.ts";

function withScratch(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "pi-skill-usage-"));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function file(path: string, text = "text\n") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

describe("skill index", () => {
  it("matches SKILL.md and other files in a skill folder, also through a symlink", () =>
    withScratch((root) => {
      const skills = join(root, "src/skills");
      file(join(skills, "fix-bug/SKILL.md"));
      file(join(skills, "fix-bug/references/checklist.md"));
      file(join(root, "README.md"));
      symlinkSync(skills, join(root, "skills-link"));
      const index = skillIndex([{ name: "fix-bug", path: join(skills, "fix-bug/SKILL.md") }]);

      assert.deepEqual(index.match(join(skills, "fix-bug/SKILL.md")), {
        skill: "fix-bug",
        file: "SKILL.md",
      });
      assert.deepEqual(index.match(join(root, "skills-link/fix-bug/references/checklist.md")), {
        skill: "fix-bug",
        file: "references/checklist.md",
      });
      assert.equal(index.match(join(root, "README.md")), undefined);
      assert.equal(
        index.match(join(skills, "fix-bug/references")),
        undefined,
        "a folder listing is not a file read",
      );
    }));

  it("gives a file to the innermost skill and matches single-file skills exactly", () =>
    withScratch((root) => {
      file(join(root, "outer/SKILL.md"));
      file(join(root, "outer/inner/SKILL.md"));
      file(join(root, "flat/notes.md"));
      file(join(root, "flat/other.md"));
      const index = skillIndex([
        { name: "outer", path: join(root, "outer/SKILL.md") },
        { name: "inner", path: join(root, "outer/inner/SKILL.md") },
        { name: "notes", path: join(root, "flat/notes.md") },
      ]);

      assert.deepEqual(index.match(join(root, "outer/inner/SKILL.md")), {
        skill: "inner",
        file: "SKILL.md",
      });
      assert.deepEqual(index.match(join(root, "flat/notes.md")), {
        skill: "notes",
        file: "notes.md",
      });
      assert.equal(index.match(join(root, "flat/other.md")), undefined);
      assert.deepEqual(index.names, ["inner", "notes", "outer"]);
    }));
});

describe("usage summary", () => {
  const record = (time: string, skill: string, extra: Partial<SkillReadRecord> = {}) =>
    JSON.stringify({
      time,
      machine: "laptop",
      cwd: "/w",
      skill,
      file: "SKILL.md",
      path: `/s/${skill}/SKILL.md`,
      nested: false,
      ...extra,
    });

  it("counts reads, sessions and projects in the period and lists unread skills", () => {
    const jsonl = [
      record("2026-11-01T00:00:00.000Z", "fix-bug", { sessionId: "old" }),
      record("2026-11-20T10:00:00.000Z", "fix-bug", { sessionId: "a", project: "pi-agent-ide" }),
      record("2026-11-21T10:00:00.000Z", "fix-bug", { sessionId: "a", project: "pi-agent-skills" }),
      record("2026-11-22T10:00:00.000Z", "fix-bug", { sessionId: "b", project: "pi-agent-ide" }),
      record("2026-11-23T10:00:00.000Z", "write-code", { sessionId: "a" }),
      "not json",
      JSON.stringify({ skill: "no-time" }),
      "",
    ].join("\n");
    const summary = summarizeSkillReads(jsonl, new Date("2026-11-15T00:00:00.000Z"), [
      "fix-bug",
      "task-work",
      "write-code",
    ]);

    assert.deepEqual(summary.rows, [
      {
        skill: "fix-bug",
        reads: 3,
        sessions: 2,
        projects: ["pi-agent-ide", "pi-agent-skills"],
        lastRead: "2026-11-22T10:00:00.000Z",
      },
      {
        skill: "write-code",
        reads: 1,
        sessions: 1,
        projects: [],
        lastRead: "2026-11-23T10:00:00.000Z",
      },
    ]);
    assert.deepEqual(summary.unread, ["task-work"]);
    assert.equal(summary.skipped, 2);

    const text = formatSkillUsage(summary, 15, "/agent/skill-usage/reads.jsonl");
    assert.match(text, /^Skill reads in the last 15 days/);
    assert.match(
      text,
      /\n {4}3 {9}2 {2}2026-11-22 10:00 {2}fix-bug {5}pi-agent-ide, pi-agent-skills\n/,
    );
    assert.match(
      text,
      /\nNot read \(1\): task-work\nSkipped 2 malformed lines\.\nLog: \/agent\/skill-usage\/reads\.jsonl$/,
    );
  });

  it("reports an empty log", () => {
    const text = formatSkillUsage(summarizeSkillReads("", new Date(0), ["fix-bug"]), 1, "/log");
    assert.equal(
      text,
      "Skill reads in the last 1 day\nNo skill reads recorded.\nNot read (1): fix-bug\nLog: /log",
    );
  });
});
