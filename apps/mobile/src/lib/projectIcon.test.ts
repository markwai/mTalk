import type { ProjectIconOverride } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isAutomaticProjectIcon, resolveProjectChipIcon, updateProjectIcons } from "./projectIcon";

const project = (title: string, projectIcon?: ProjectIconOverride, isScratch?: true) => ({
  title,
  workspaceRoot: `/work/${title}`,
  projectIcon,
  ...(isScratch ? { isScratch } : {}),
});

describe("resolveProjectChipIcon", () => {
  const favicon = () => "https://env.example/favicon.png";

  it("prefers a custom icon over the favicon", () => {
    expect(
      resolveProjectChipIcon(
        project("t3code", { kind: "monogram", text: "Q7", color: "violet" }),
        null,
        favicon,
      ),
    ).toEqual({ kind: "monogram", text: "Q7", color: "violet" });
    expect(
      resolveProjectChipIcon(project("t3code", { kind: "emoji", emoji: "🚀" }), null, favicon),
    ).toEqual({ kind: "emoji", emoji: "🚀" });
    expect(
      resolveProjectChipIcon(
        project("Zermatt", { kind: "lucide", name: "snowflake", color: "cyan" }),
        null,
        favicon,
      ),
    ).toEqual({ kind: "lucide", name: "snowflake", color: "cyan" });
  });

  it("keeps a customized scratch icon in thread chips", () => {
    expect(
      resolveProjectChipIcon(
        project("No project", { kind: "lucide", name: "rocket", color: "violet" }, true),
        "/tmp/scratch",
        favicon,
      ),
    ).toEqual({ kind: "lucide", name: "rocket", color: "violet" });
    expect(
      resolveProjectChipIcon(
        project(
          "No project",
          { kind: "lucide", name: "message-square-dashed", color: "gray" },
          true,
        ),
        "/tmp/scratch",
        favicon,
      ),
    ).toBeNull();
  });
});

describe("project icon updates", () => {
  const members = [project("East"), project("West"), project("South")];
  const choice = { kind: "lucide", name: "rocket", color: "violet" } as const;

  it("checks the entire scope before saving or resetting", async () => {
    for (const icon of [choice, null]) {
      const writes: string[] = [];
      const result = await updateProjectIcons(
        members,
        icon,
        (member) => member.title !== "West",
        async (member) => {
          writes.push(member.title);
          return null;
        },
      );
      expect(writes).toEqual([]);
      expect(result).toEqual({ member: members[1], completed: 0, error: null });
    }
  });

  it("clears the previous image on each write, stops on failure and reports progress", async () => {
    const writes: string[] = [];
    const result = await updateProjectIcons(
      members,
      choice,
      () => true,
      async (member, input) => {
        expect(input).toEqual({ projectIcon: choice, faviconPath: null });
        writes.push(member.title);
        return member.title === "West" ? "Disconnected" : null;
      },
    );
    expect(writes).toEqual(["East", "West"]);
    expect(result).toEqual({ member: members[1], completed: 1, error: "Disconnected" });
  });

  it("rechecks write access between checkouts", async () => {
    let allowed = true;
    const result = await updateProjectIcons(
      members,
      choice,
      () => allowed,
      async () => {
        allowed = false;
        return null;
      },
    );
    expect(result).toEqual({ member: members[1], completed: 1, error: null });
  });

  it("resets each checkout to its own default, including scratch and file overrides", async () => {
    const group = [
      project("No project", choice, true),
      { ...project("East"), faviconPath: "assets/old.png" },
    ];
    expect(group.some(isAutomaticProjectIcon)).toBe(false);
    const writes: unknown[] = [];
    expect(
      await updateProjectIcons(
        group,
        null,
        () => true,
        async (member, input) => {
          writes.push(input);
          expect(isAutomaticProjectIcon({ ...member, ...input })).toBe(true);
          return null;
        },
      ),
    ).toBeNull();
    expect(writes).toEqual([
      {
        projectIcon: { kind: "lucide", name: "message-square-dashed", color: "gray" },
        faviconPath: null,
      },
      { projectIcon: null, faviconPath: null },
    ]);
  });

  it("keeps Android's existing initials and native scratch chip", () => {
    expect(resolveProjectChipIcon(project("West", choice), null, () => null, false)).toEqual({
      kind: "monogram",
      text: "WT",
      color: "violet",
    });
    expect(
      resolveProjectChipIcon(project("No project", choice, true), null, () => null, false),
    ).toBeNull();
  });
});
