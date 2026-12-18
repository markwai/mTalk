import { expect, it } from "@effect/vitest";
import { EnvironmentId, MTALK_APP_PROJECT_ID, Project } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Projects from "../../project/ProjectService.ts";
import { appTestLayer } from "./App.testkit.ts";
import { ensureReservedProject } from "./reservedProject.ts";

const decodeProject = Schema.decodeUnknownEffect(Project);
it.layer(appTestLayer)("reserved project startup", (it) => {
  it.effect("creates the stable local project once and regenerates on every startup", () =>
    Effect.gen(function* () {
      let existing = Option.none<Project>();
      let creates = 0;
      let updates = 0;
      const commandIds: string[] = [];
      const projects = Layer.mock(Projects.ProjectService)({
        getById: (id) =>
          Effect.sync(() => {
            expect(id).toBe(MTALK_APP_PROJECT_ID);
            return existing;
          }),
        create: (input) =>
          decodeProject({
            ...input,
            id: input.projectId,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            deletedAt: null,
          }).pipe(
            Effect.orDie,
            Effect.tap((project) =>
              Effect.sync(() => {
                existing = Option.some(project);
                creates++;
              }),
            ),
          ),
        update: (input) =>
          Effect.sync(() => {
            expect(
              input.allowReservedWorkspaceRoot === true || input.allowReservedTitleUpdate === true,
            ).toBe(true);
            updates++;
            commandIds.push(String(input.commandId));
            const next = {
              ...Option.getOrThrow(existing),
              title: input.title ?? Option.getOrThrow(existing).title,
              workspaceRoot: input.workspaceRoot ?? Option.getOrThrow(existing).workspaceRoot,
            };
            existing = Option.some(next);
            return next;
          }),
      });
      const environment = ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("app-test-env")),
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("app-test-env"),
          label: "Test Mac",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "dev",
          capabilities: { repositoryIdentity: false },
        }),
      });
      const run = ensureReservedProject().pipe(
        Effect.provide(projects),
        Effect.provideService(ServerEnvironment.ServerEnvironment, environment),
      );
      const first = yield* run;
      const second = yield* run;
      expect(second).toEqual(first);
      expect(creates).toBe(1);
      expect(updates).toBe(0);
      expect(Option.getOrThrow(existing).workspaceRoot).toBe(first.workspaceRoot);
      expect(first.title).toBe("Your Velo App");
      // Simulate copied dev state pointing at a stale prod workspaceRoot: startup reconciles it.
      existing = Option.some({
        ...Option.getOrThrow(existing),
        workspaceRoot: "/Users/prod/.mtalk/app",
      });
      yield* run;
      expect(updates).toBe(1);
      expect(commandIds).toEqual([`mtalk:app:reconcile:${first.workspaceRoot}`]);
      expect(Option.getOrThrow(existing).workspaceRoot).toBe(first.workspaceRoot);
      // A pre-rename install has the reserved project under an obsolete title. Startup repairs it
      // through a distinct meta-update command, and a later startup is a no-op.
      existing = Option.some({ ...Option.getOrThrow(existing), title: "Older App" });
      yield* run;
      expect(updates).toBe(2);
      expect(commandIds).toEqual([
        `mtalk:app:reconcile:${first.workspaceRoot}`,
        `mtalk:app:reconcile-title:Your Velo App:${first.workspaceRoot}`,
      ]);
      expect(Option.getOrThrow(existing).title).toBe("Your Velo App");
      yield* run;
      expect(updates).toBe(2);
      expect(Option.getOrThrow(existing).workspaceRoot).toBe(first.workspaceRoot);
    }),
  );
});
