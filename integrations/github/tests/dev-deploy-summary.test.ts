import { expect, it } from "vitest";
import { deployNoticeKind, deploySummary } from "#github/broker/deploy-summary.ts";

it("reports a skipped deploy with its checkout reason", () => {
  const reason = "pi-agent-skills: skipped dirty checkout /fixture/pi-agent-skills";
  const message = deploySummary("skipped", "acme/repo", "develop", reason);
  expect(message).toMatch(/^Deploy skipped:/);
  expect(message).toContain(reason);
  expect(message).not.toMatch(/Deploy failed:/);
  expect(deployNoticeKind("skipped")).toBe("skipped");
});

it("keeps failed deploys as failures even if a skipped reason is present", () => {
  const message = deploySummary("failed", "acme/repo", "develop", "skipped fixture");
  expect(message).toMatch(/^Deploy failed:/);
  expect(message).toContain("acme/repo");
  expect(message).toContain("develop");
  expect(deployNoticeKind("failed")).toBe("red");
  expect(deployNoticeKind()).toBe("red");
});
