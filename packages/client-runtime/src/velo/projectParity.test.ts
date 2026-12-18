import { buildProjectGroups } from "../state/projectGrouping.ts";
import type { EnvironmentProject } from "../state/models.ts";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  buildProjectParity,
  type ParityProject,
  type ProjectParityClone,
  type ProjectParityMachine,
} from "./projectParity.ts";

const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");
function project(
  id: string,
  environmentId = first,
  key: string | null = "example.org/team/repo",
  path = "/work/repo",
): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    title: id,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    environmentId,
    workspaceRoot: path,
    repositoryIdentity: key
      ? {
          canonicalKey: key,
          rootPath: "/work/repo",
          locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${key}.git` },
        }
      : null,
  };
}
function group(projects: readonly ParityProject[], projectKey = "example.org/team/repo") {
  return { projectKey, memberProjects: projects, isScratch: false };
}
function machine(
  environmentId = second,
  overrides: Partial<ProjectParityMachine> = {},
): ProjectParityMachine {
  return {
    environmentId,
    connected: true,
    hasSnapshot: true,
    canClone: true,
    supportsClone: true,
    ...overrides,
  };
}
function clone(
  phase: ProjectParityClone["snapshot"]["phase"],
  overrides: Partial<ProjectParityClone["snapshot"]> = {},
): ProjectParityClone {
  return {
    environmentId: second,
    snapshot: {
      projectId: ProjectId.make("cloned"),
      remoteUrl: "git@example.org:team/repo.git",
      destinationPath: "/work/repo",
      repository: null,
      phase,
      stage: "receiving",
      percent: 42,
      detail: null,
      error: null,
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: null,
      sequence: 1,
      ...overrides,
    },
  };
}

describe("project parity", () => {
  it("keeps checkout grouping and forks separate while counting repository presence", () => {
    const a = project("a");
    const b = project("b", second);
    const c = project("c", second, undefined, "/other/repo");
    const fork = project("fork", first, "example.org/another/repo");
    const result = buildProjectParity(
      [group([a], "separate-a"), group([b, c]), group([fork], "fork")],
      [machine(first), machine()],
      [],
    );
    expect(result.rows[0]?.states.get(second)).toEqual({ kind: "present", projects: [b, c] });
    expect(result.rows[2]?.states.get(second)).toEqual({ kind: "missing", reason: "can-add" });
    expect(result.missingCount).toBe(1);
    expect(result.missingByMachine.get(second)).toBe(1);
  });

  it.each([
    [{}, "can-add"],
    [{ canClone: false }, "not-allowed"],
    [{ supportsClone: false }, "too-old"],
  ] as const)("explains missing state %j", (overrides, reason) => {
    const result = buildProjectParity([group([project("a")])], [machine(second, overrides)], []);
    expect(result.rows[0]?.states.get(second)).toEqual({ kind: "missing", reason });
  });

  it("does not join folders without remotes by name and leaves scratch cells empty", () => {
    const a = project("a", first, null);
    const b = project("b", second, null);
    const result = buildProjectParity(
      [group([a], "a"), group([b], "b"), { ...group([a], "scratch"), isScratch: true }],
      [machine()],
      [],
    );
    expect(result.rows.map((row) => row.states.get(second))).toEqual([
      { kind: "missing", reason: "no-remote" },
      { kind: "present", projects: [b] },
      { kind: "scratch" },
    ]);
  });

  it("distinguishes a registered subfolder from its repository on the other machine", () => {
    const nested = project("nested", first, undefined, "/work/repo/packages/app");
    const root = project("root", second);
    const groups = [group([nested], "example.org/team/repo::packages/app"), group([root])];
    expect(buildProjectParity(groups, [machine()], []).rows[0]?.states.get(second)).toEqual({
      kind: "missing",
      reason: "repository-there",
    });
    const other = project("other", second, undefined, "/work/repo/packages/app");
    expect(
      buildProjectParity([...groups, group([other])], [machine()], []).rows[0]?.states.get(second),
    ).toEqual({ kind: "present", projects: [other] });
  });

  it("uses the origin identity for forks", () => {
    const fork = project("fork");
    const upstreamWithOrigin = {
      ...fork,
      repositoryIdentity: {
        ...fork.repositoryIdentity!,
        canonicalKey: "example.org/upstream/repo",
        origin: {
          canonicalKey: "example.org/team/repo",
          remoteUrl: "https://example.org/team/repo.git",
        },
      },
    };
    const target = project("target", second);
    expect(
      buildProjectParity(
        [group([upstreamWithOrigin, target])],
        [machine()],
        [],
      ).rows[0]?.states.get(second)?.kind,
    ).toBe("present");
  });

  it("keeps offline presence and missing last-known, and unknown lists distinct", () => {
    const groups = [group([project("a")])];
    expect(
      buildProjectParity(groups, [machine(first, { connected: false })], []).rows[0]?.states.get(
        first,
      )?.kind,
    ).toBe("offline");
    const missing = buildProjectParity(groups, [machine(second, { connected: false })], []);
    expect(missing.rows[0]?.states.get(second)).toEqual({ kind: "offline", projects: [] });
    expect(missing.missingCount).toBe(1);
    expect(
      buildProjectParity(groups, [machine(second, { hasSnapshot: false })], []).rows[0]?.states.get(
        second,
      ),
    ).toEqual({ kind: "unknown" });
    expect(
      buildProjectParity(
        groups,
        [machine(second, { supportsClone: undefined })],
        [],
      ).rows[0]?.states.get(second),
    ).toEqual({ kind: "unknown" });
    const unpaired = buildProjectParity(groups, [machine(second, { paired: false })], []);
    expect(unpaired.rows[0]?.states.size).toBe(0);
    expect(unpaired.unpairedMachines).toHaveLength(1);
  });

  it.each(["running", "failed", "cancelled", "done"] as const)(
    "matches %s clone by URL before identity arrives and hides its temporary row",
    (phase) => {
      const record = clone(phase);
      const temporary = project("cloned", second, null);
      const result = buildProjectParity(
        [group([project("a")]), group([temporary], "temporary")],
        [machine()],
        [record],
      );
      expect(result.rows[0]?.states.get(second)?.kind).toBe(
        phase === "running" ? "cloning" : phase === "done" ? "present" : "failed",
      );
      expect(result.rows).toHaveLength(1);
      if (phase === "done") {
        expect(result.rows[0]?.states.get(second)).toMatchObject({ projects: [temporary] });
        expect(
          buildProjectParity([group([project("a")])], [machine()], [record]).rows[0]?.states.get(
            second,
          ),
        ).toEqual({ kind: "missing", reason: "can-add" });
      }
      const standalone = buildProjectParity(
        [group([temporary], "temporary")],
        [machine()],
        [record],
      );
      expect(standalone.rows).toHaveLength(1);
      if (phase === "done") {
        expect(
          buildProjectParity(
            [group([project("a")])],
            [machine()],
            [{ ...record, copyingFiles: true }],
          ).rows[0]?.states.get(second)?.kind,
        ).toBe("copying");
      }
    },
  );

  it("lets a later successful clone in another folder supersede a historical failure", () => {
    const failed = clone("failed", { projectId: ProjectId.make("old"), sequence: 5 });
    const completed = clone("done", { projectId: ProjectId.make("new"), sequence: 10 });
    expect(
      buildProjectParity(
        [group([project("a"), project("new", second)])],
        [machine()],
        [failed, completed],
      ).rows[0]?.states.get(second)?.kind,
    ).toBe("present");
    expect(
      buildProjectParity(
        [group([project("a"), project("new", second)])],
        [machine()],
        [failed],
      ).rows[0]?.states.get(second)?.kind,
    ).toBe("present");
  });

  it("matches a clone by scoped project id when its remote spelling is different", () => {
    const temporary = project("cloned", second, null);
    const record = clone("running", { remoteUrl: "https://alias.example.net/team/repo" });
    const completed = clone("done");
    const stillRunning = clone("running", { projectId: ProjectId.make("another-clone") });
    expect(
      buildProjectParity(
        [group([project("a")])],
        [machine()],
        [completed, stillRunning],
      ).rows[0]?.states.get(second)?.kind,
    ).toBe("cloning");
    const groups = buildProjectGroups({
      projects: [project("a"), temporary],
      settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    }).map((entry) => ({
      projectKey: entry.key,
      memberProjects: entry.members.map((member) => member.project),
    }));
    const result = buildProjectParity(groups, [machine()], [record]);
    expect(
      result.rows.find((row) => row.group.memberProjects.includes(temporary))?.states.get(second)
        ?.kind,
    ).toBe("cloning");
    expect(
      result.rows.find((row) => !row.group.memberProjects.includes(temporary))?.states.get(second),
    ).toEqual({ kind: "missing", reason: "can-add" });
    expect(
      buildProjectParity(
        [group([project("a")])],
        [machine(second, { connected: false })],
        [record],
      ).rows[0]?.states.get(second)?.kind,
    ).toBe("offline");
  });
});
