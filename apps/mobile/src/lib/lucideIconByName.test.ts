import { icons } from "lucide";
import { describe, expect, it } from "vite-plus/test";

import {
  LUCIDE_SHAPE_TAGS,
  lucideIconByName,
  filterProjectIconNames,
  isSameLucideIcon,
} from "./lucideIconByName";

describe("lucideIconByName", () => {
  it("resolves picker names and deprecated aliases, and falls back to folder-code", () => {
    expect(lucideIconByName("camera-icon")).toBe(icons.Camera);
    expect(lucideIconByName("lucide-camera")).toBe(icons.Camera);
    expect(lucideIconByName("snowflake")).toBe(icons.Snowflake);
    expect(lucideIconByName("gamepad-2")).toBe(icons.Gamepad2);
    expect(lucideIconByName("code-2")).toBe(icons.CodeXml);
    expect(lucideIconByName("globe-2")).toBe(icons.Earth);
    expect(lucideIconByName("layers-3")).toBe(icons.Layers);
    expect(lucideIconByName("alert-circle")).toBe(icons.CircleAlert);
    expect(lucideIconByName("not-a-lucide-icon")).toBe(icons.FolderCode);
    expect(lucideIconByName("__proto__")).toBe(icons.FolderCode);
  });

  it("keeps exact matches ahead of the result cap, including short common names", () => {
    for (const name of ["square", "x"]) {
      const matches = filterProjectIconNames(name);
      expect(matches[0]).toBe(name);
      expect(matches).toHaveLength(60);
    }
    expect(filterProjectIconNames(" CODE  2 ")[0]).toBe("code-2");
    for (const [name, node] of Object.entries(icons)) {
      const query = (name.match(/[A-Z][a-z]*|[0-9]+[a-z]*/g) ?? []).join("-").toLowerCase();
      expect(filterProjectIconNames(query)[0]).toBe(query);
      expect(lucideIconByName(query)).toBe(node);
    }
  });

  it("shows each shape once and keeps a non-preset selection after clearing search", () => {
    expect(filterProjectIconNames("", "snowflake")[0]).toBe("snowflake");
    expect(filterProjectIconNames("  ", "code-xml")).toContain("code-xml");
    for (const names of [filterProjectIconNames("check"), filterProjectIconNames("", "code-xml")]) {
      expect(new Set(names.map(lucideIconByName)).size).toBe(names.length);
    }
  });

  it("keeps an alias selected in search without treating unknown names as folder-code", () => {
    const matches = filterProjectIconNames("layer", "layers-3");
    expect(matches.filter((name) => isSameLucideIcon("layers-3", name))).toEqual(["layers"]);
    expect(isSameLucideIcon("camera-icon", "camera")).toBe(true);
    expect(isSameLucideIcon("unknown-future-icon", "folder-code")).toBe(false);
    expect(filterProjectIconNames("", "unknown-future-icon")).toContain("folder-code");
  });

  it("draws every shape Lucide ships", () => {
    const tags = new Set(Object.values(icons).flatMap((node) => node.map(([tag]) => tag)));
    expect([...tags].sort()).toEqual([...LUCIDE_SHAPE_TAGS]);
  });
});
