import { icons } from "lucide";
import { describe, expect, it } from "vite-plus/test";

import { LUCIDE_SHAPE_TAGS, lucideIconByName, lucideIconNames } from "./lucideIconByName";

describe("lucideIconByName", () => {
  it("resolves picker names and deprecated aliases, and falls back to folder-code", () => {
    expect(lucideIconByName("snowflake")).toBe(icons.Snowflake);
    expect(lucideIconByName("gamepad-2")).toBe(icons.Gamepad2);
    expect(lucideIconByName("code-2")).toBe(icons.CodeXml);
    expect(lucideIconByName("globe-2")).toBe(icons.Earth);
    expect(lucideIconByName("layers-3")).toBe(icons.Layers);
    expect(lucideIconByName("alert-circle")).toBe(icons.CircleAlert);
    expect(lucideIconByName("not-a-lucide-icon")).toBe(icons.FolderCode);
    expect(lucideIconByName("__proto__")).toBe(icons.FolderCode);
  });

  it("can find every shipped icon by its saved name", () => {
    expect(new Set(lucideIconNames.map(lucideIconByName))).toEqual(new Set(Object.values(icons)));
  });

  it("draws every shape Lucide ships", () => {
    const tags = new Set(Object.values(icons).flatMap((node) => node.map(([tag]) => tag)));
    expect([...tags].sort()).toEqual([...LUCIDE_SHAPE_TAGS]);
  });
});
