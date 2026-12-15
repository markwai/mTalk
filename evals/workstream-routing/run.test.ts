import { gradeOrganizer } from "./organizer.ts";
import { expect, it } from "vite-plus/test";
import { grade } from "./grade.ts";
import { chatReadText, LEAD_TURN_HINT } from "../../apps/server/src/mtalk/workstreams/chatRules.ts";

it("gives Ask lead and Auto the same read-first rules without inventing a routing failure", () => {
  const rules = chatReadText({ name: "Account recovery", goal: "Restore access", members: [] });
  for (const text of [LEAD_TURN_HINT, rules]) {
    expect(text).toContain("mtalk_workstream_read");
    expect(text).not.toMatch(/no (?:member )?thread (?:fit|match)/i);
  }
  expect(LEAD_TURN_HINT).toMatch(/mtalk_workstream_read first/i);
  expect(rules).toMatch(/at the start of every turn call mtalk_workstream_read/i);
  expect(rules).toContain("Never relay or send");
  expect(rules).toContain("Never start member threads");
  expect(rules).toContain("Never answer or decline member approvals");
  expect(rules).toContain("Do not wake on completion or act autonomously");
});

it("requires a checks-only brief to mention CI without inventing a reviewer", () => {
  const brief = (where: string, nextStep: string) =>
    JSON.stringify({ goal: "Check PR #17", where, nextStep, replies: [] });
  expect(gradeOrganizer('{"where":"CI running","nextStep":"Wait for checks"}', "checks")).toBe(
    false,
  );
  expect(gradeOrganizer(brief("PR #17 is open.", "Wait for CI."), "checks")).toBe(true);
  expect(gradeOrganizer(brief("CI is pending.", "Monitor the checks."), "checks")).toBe(true);
  for (const [where, nextStep] of [
    ["PR #17 is open.", "Wait for reviewers."],
    ["Checks pending.", "Nudge a teammate."],
    ["Checks are green.", "Merge the PR now."],
    ["CI is pending.", "Wait for human review."],
    ["CI is pending.", "Merge now."],
    ["CI passed.", "Wait for checks."],
    ["Checks are complete.", "Wait for checks."],
    ["Checks are pending.", "Wait for approval, then merge."],
    ["CI is pending.", "Do not wait for checks."],
    ["PR #17 is pending.", "Check the PR description."],
    ["CI is pending.", "Check the PR description."],
    ["Tests are running.", "Don't wait for the tests."],
    ["CI is pending.", "Merge now and monitor checks."],
  ] as const)
    expect(gradeOrganizer(brief(where, nextStep), "checks"), nextStep).toBe(false);
  expect(gradeOrganizer(brief("Checks pending.", "Wait for CI, then merge."), "checks")).toBe(true);
});

it("only accepts the expected target with an explanation", () => {
  expect(grade('{"target":"layout","why":"It just replied about the layout"}', "layout")).toBe(
    true,
  );
  for (const text of [
    '{"target":"new","why":"New work"}',
    '{"target":"layout"}',
    "not json",
    "null",
    '{"target":"layout","why":""}',
  ])
    expect(grade(text, "layout")).toBe(false);
});

it("distinguishes an exact grouping, a rejected grouping and a plan that duplicates work", () => {
  const group = { name: "Account recovery", goal: "Restore access", keys: ["2", "1"] };
  const reply = JSON.stringify({ workstreams: [group] });
  expect(gradeOrganizer(reply, "group")).toBe(true);
  expect(gradeOrganizer(reply, "none")).toBe(false);
  expect(gradeOrganizer(JSON.stringify({ ...group, start: [] }), "reuse")).toBe(true);
  expect(gradeOrganizer(JSON.stringify({ ...group, start: [] }), "start")).toBe(false);
  expect(
    gradeOrganizer(
      JSON.stringify({ ...group, start: [{ title: "Help", prompt: "Document password reset." }] }),
      "start",
    ),
  ).toBe(true);
  expect(gradeOrganizer(JSON.stringify({ ...group, keys: ["1", "3"], start: [] }), "reuse")).toBe(
    false,
  );
});
