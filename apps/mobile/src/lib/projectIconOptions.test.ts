import { describe, expect, it } from "vite-plus/test";

import { filterProjectIconNames, singleEmoji, isValidProjectMonogram } from "./projectIconOptions";

describe("mobile project icon picker values", () => {
  it("matches desktop search normalization and keeps aliases", () => {
    expect(filterProjectIconNames("", [], "snowflake")[0]).toBe("snowflake");
    expect(
      filterProjectIconNames("  ", [], "code-2").filter((name) => name === "code-2"),
    ).toHaveLength(1);
    expect(
      filterProjectIconNames(
        "box",
        Array.from({ length: 65 }, (_, index) => "box-" + index),
      ),
    ).toHaveLength(60);
    expect(filterProjectIconNames("code 2", ["folder-code", "code-2"])).toEqual(["code-2"]);
  });

  it("counts Unicode graphemes without Intl.Segmenter", () => {
    expect(isValidProjectMonogram("A")).toBe(true);
    expect(isValidProjectMonogram("👩‍💻")).toBe(false);
    expect(isValidProjectMonogram("AB")).toBe(true);
    expect(isValidProjectMonogram("ABC")).toBe(false);
    expect(isValidProjectMonogram("北京")).toBe(true);
    expect(isValidProjectMonogram("क्षA")).toBe(true);
    expect(isValidProjectMonogram("क्षAB")).toBe(false);
    expect(isValidProjectMonogram("A!")).toBe(false);
  });

  it("accepts one complete emoji and rejects pasted text", () => {
    expect(singleEmoji("👩‍💻")).toBe("👩‍💻");
    expect(singleEmoji("🇺🇸")).toBe("🇺🇸");
    expect(singleEmoji("  👩🏽‍💻 ")).toBe("👩🏽‍💻");
    expect(singleEmoji("1️⃣")).toBe("1️⃣");
    for (const invalid of ["", "1", "🇺", "abc", "👋🏽 ok", "🚀🚀"]) {
      expect(singleEmoji(invalid)).toBeNull();
    }
  });
});
