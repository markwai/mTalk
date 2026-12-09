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
