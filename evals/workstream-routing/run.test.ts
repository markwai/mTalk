import { gradeOrganizer } from "./organizer.ts";
import { expect, it } from "vite-plus/test";
import { grade } from "./grade.ts";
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
