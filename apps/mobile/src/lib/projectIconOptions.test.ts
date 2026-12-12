import { describe, expect, it } from "vite-plus/test";

import { singleEmoji, isValidProjectMonogram } from "./projectIconOptions";

describe("mobile project icon picker values", () => {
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
