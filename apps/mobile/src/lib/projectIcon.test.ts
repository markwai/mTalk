import { EnvironmentId, ProjectId, type ProjectIconOverride } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../state/atom-registry";
import {
  canWriteProjectIcon,
  pendingProjectIconsAtom,
  projectIconScope,
  projectIconsPending,
  updateProjectIcons,
} from "../state/projectIconUpdates";
import { isAutomaticProjectIcon, resolveProjectChipIcon } from "./projectIcon";

const project = (title: string, projectIcon?: ProjectIconOverride, isScratch?: true) => ({
  title,
  environmentId: EnvironmentId.make(title),
  id: ProjectId.make("project"),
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
    const bubble = { kind: "lucide", name: "message-square-dashed", color: "gray" } as const;
    expect(resolveProjectChipIcon(project("No project", bubble, true), null, favicon)).toBeNull();
    expect(resolveProjectChipIcon(project("East", bubble), null, favicon)).toEqual(bubble);
    const custom = { ...bubble, color: "red" } as const;
    expect(resolveProjectChipIcon(project("No project", custom, true), null, favicon)).toEqual(
      custom,
    );
  });
});

describe("project icon updates", () => {
  const members = [project("East"), project("West"), project("South")] as const;
  const [east, west] = members;
  const choice = { kind: "lucide", name: "rocket", color: "violet" } as const;

  it("preflights every selected checkout and only writes after narrowing to a writable machine", async () => {
    const connected = { connection: { phase: "connected" as const }, serverConfig: {} };
    const offline = { ...connected, connection: { phase: "offline" as const } };
    const selected = new Set([east.environmentId]);
    const all = projectIconScope([east, west], null, selected);
    expect(projectIconScope([west, east], null, selected).representative).toBe(east);
    expect(all.members).toEqual([east, west]);
    const narrowed = projectIconScope(all.members, selected, selected);
    expect(narrowed.members).toEqual([east]);
    expect(narrowed.representative).toBe(east);
    expect(projectIconScope(all.members, selected, new Set()).members).toEqual([east]);
    for (const [machine, allowed] of [
      [offline, true],
      [{ ...connected, serverConfig: null }, true],
      [connected, false],
    ] as const) {
      const writable = (member: typeof east) =>
        member === east
          ? canWriteProjectIcon(connected, true)
          : canWriteProjectIcon(machine, allowed);
      for (const icon of [choice, null]) {
        const writes: string[] = [];
        const write = async (member: typeof east) => {
          writes.push(member.title);
          return null;
        };
        const result = await updateProjectIcons(all.members, icon, writable, write);
        expect(writes).toEqual([]);
        expect(result).toEqual({ member: west, completed: 0, error: null });
        expect(await updateProjectIcons(narrowed.members, icon, writable, write)).toBeNull();
        expect(writes).toEqual(["East"]);
      }
    }
  });

  it("keeps a pending reset locked across unmount and a remount scoped to the second checkout", async () => {
    const first = Promise.withResolvers<void>();
    const writes: string[] = [];
    const unmount = appAtomRegistry.mount(pendingProjectIconsAtom);
    const reset = updateProjectIcons(
      [east, west],
      null,
      () => true,
      async (member) => {
        writes.push(member.title);
        if (member === east) await first.promise;
        return null;
      },
    );
    unmount();
    await new Promise<void>((resolve) =>
      appAtomRegistry.schedulerAsync.makeDispatcher().scheduleTask(resolve, 0),
    );
    const stop = appAtomRegistry.mount(pendingProjectIconsAtom);
    const narrowed = [{ ...west }];
    const save = () =>
      updateProjectIcons(
        narrowed,
        choice,
        () => true,
        async () => {
          writes.push("Save");
          return null;
        },
      );
    try {
      expect(projectIconsPending(narrowed, appAtomRegistry.get(pendingProjectIconsAtom))).toBe(
        true,
      );
      expect(await save()).toBe("pending");
      expect(writes).toEqual(["East"]);
    } finally {
      stop();
      first.resolve();
      await reset;
    }
    expect(await save()).toBeNull();
    expect(writes).toEqual(["East", "West", "Save"]);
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
