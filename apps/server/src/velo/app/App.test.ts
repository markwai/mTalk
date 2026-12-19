import { appTestLayer } from "./App.testkit.ts";
import { expect, it } from "@effect/vitest";
import {
  VeloConfigSchemas,
  VeloConfigError,
  ProjectId,
  SecretRef,
  type VeloConfigUpdateResult,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../../config.ts";
import * as Settings from "../../serverSettings.ts";
import * as FleetSettingsService from "../fleetSettings/FleetSettingsService.ts";
import * as Backend from "./ConfigBackend.ts";
import { AppJournal } from "./AppJournal.ts";
import * as Config from "./VeloConfigService.ts";
import { generateWorkspace, configSchemas, appWorkspaceRoot } from "./workspace.ts";
import { classify, redact, redactPathValue } from "./safety.ts";
import { injectSecretValue, parseSecretFileSpec } from "./cli.ts";

const agent = {
  actor: "test:thread",
  live: true,
  runtimeMode: "full-access",
  interactionMode: "default",
};
const applied = (result: VeloConfigUpdateResult) => {
  expect(result.status).toBe("applied");
  if (result.status !== "applied") throw new Error("Expected applied");
  return result.change;
};
const refused = <A, R>(
  effect: Effect.Effect<A, VeloConfigError, R>,
  code: VeloConfigError["code"],
) =>
  effect.pipe(
    Effect.flip,
    Effect.map((e) => expect(e.code).toBe(code)),
  );

it.layer(appTestLayer)("Your Velo App", (it) => {
  it.effect(
    "applies every schema-valid setting directly and rejects non-schema / patch-only keys",
    () =>
      Effect.gen(function* () {
        for (const key of Object.keys(VeloConfigSchemas.serverSettings.fields)) {
          expect(classify("serverSettings", key, true), key).toBe("tier1");
        }
        const service = yield* Config.VeloConfigService;
        const beforeWorkflows = yield* service.read({
          scope: "serverSettings",
          path: "workflowsEnabled",
        });
        const wfChange = applied(
          yield* service.update(
            { scope: "serverSettings", path: "workflowsEnabled", value: !beforeWorkflows.value },
            agent,
          ),
        );
        expect(
          (yield* service.read({ scope: "serverSettings", path: "workflowsEnabled" })).value,
        ).toBe(!beforeWorkflows.value);
        applied(yield* service.revert(wfChange.changeId, agent));
        expect(yield* service.read({ scope: "serverSettings", path: "workflowsEnabled" })).toEqual(
          beforeWorkflows,
        );

        const routingChange = applied(
          yield* service.update(
            { scope: "serverSettings", path: "veloHubRoutingPaused", value: true },
            agent,
          ),
        );
        expect(
          (yield* service.read({ scope: "serverSettings", path: "veloHubRoutingPaused" })).value,
        ).toBe(true);
        applied(yield* service.revert(routingChange.changeId, agent));

        // Unknown, non-setting, and patch-only imperative keys fail schema validation cleanly.
        for (const badPath of [
          "futureUnknownSetting",
          "auth",
          "uninstall",
          "sessions",
          "setModelFavorites",
          "setModelsHidden",
          "setProviderModelOrder",
          "migrateModelPreferences",
        ]) {
          yield* refused(
            service.update({ scope: "serverSettings", path: badPath, value: false }, agent),
            "invalid",
          );
        }
      }),
  );

  it.effect("tier 1 applies and undo restores the actual setting", () =>
    Effect.gen(function* () {
      const service = yield* Config.VeloConfigService;
      const before = yield* service.read({
        scope: "serverSettings",
        path: "keepAwakeWhileAgentsWork",
      });
      const change = applied(
        yield* service.update(
          { scope: "serverSettings", path: "keepAwakeWhileAgentsWork", value: !before.value },
          agent,
        ),
      );
      expect(
        (yield* service.read({ scope: "serverSettings", path: "keepAwakeWhileAgentsWork" })).value,
      ).toBe(!before.value);
      applied(yield* service.revert(change.changeId, agent));
      expect(
        yield* service.read({ scope: "serverSettings", path: "keepAwakeWhileAgentsWork" }),
      ).toEqual(before);
      expect(
        (yield* service.changes()).changes.find((c) => c.changeId === change.changeId)?.revertedAt,
      ).not.toBeNull();
    }),
  );

  it.effect("lists the latest 50 changes unless asked for up to 200", () =>
    Effect.gen(function* () {
      const service = yield* Config.VeloConfigService;
      const path = { scope: "serverSettings" as const, path: "keepAwakeWhileAgentsWork" };
      for (let index = 0; index < 60; index++) {
        const current = yield* service.read(path);
        applied(yield* service.update({ ...path, value: !current.value }, agent));
      }
      expect((yield* service.changes()).changes).toHaveLength(50);
      const retained = (yield* service.changes({ limit: 200 })).changes;
      expect(retained.length).toBeGreaterThanOrEqual(60);
      expect(retained.length).toBeLessThanOrEqual(200);
    }),
  );

  it.effect("MCP servers, script keybindings, and fleet profile apply directly and undo", () =>
    Effect.gen(function* () {
      const service = yield* Config.VeloConfigService;
      const value = {
        demo: { enabled: true, transport: { type: "stdio", command: "demo", args: [], env: [] } },
      };
      const change = applied(yield* service.update({ scope: "mcpServers", value }, agent));
      expect((yield* service.read({ scope: "mcpServers" })).value).toMatchObject(value);
      applied(yield* service.revert(change.changeId, agent));
      expect((yield* service.read({ scope: "mcpServers" })).value).toEqual({});

      const keyChange = applied(
        yield* service.update(
          { scope: "keybindings", value: [{ key: "mod+j", command: "script.demo.run" }] },
          agent,
        ),
      );
      // Indexed keybinding edit journals just the leaf and reverts cleanly.
      const keyLeaf = applied(
        yield* service.update({ scope: "keybindings", path: "0.key", value: "mod+k" }, agent),
      );
      expect(keyLeaf.diff.after).toBe("mod+k");
      applied(yield* service.revert(keyLeaf.changeId, agent));
      expect((yield* service.read({ scope: "keybindings", path: "0.key" })).value).toBe("mod+j");
      applied(yield* service.revert(keyChange.changeId, agent));
      expect((yield* service.read({ scope: "keybindings" })).value).toEqual([]);

      const beforeRepo = yield* service.read({ scope: "fleetProfile", path: "configRepoFullName" });
      const repoChange = applied(
        yield* service.update(
          { scope: "fleetProfile", path: "configRepoFullName", value: "acme/mtalk-config" },
          agent,
        ),
      );
      expect(
        (yield* service.read({ scope: "fleetProfile", path: "configRepoFullName" })).value,
      ).toBe("acme/mtalk-config");
      applied(yield* service.revert(repoChange.changeId, agent));
      expect(yield* service.read({ scope: "fleetProfile", path: "configRepoFullName" })).toEqual(
        beforeRepo,
      );
      yield* service.validate();
    }),
  );

  it.effect(
    "stores secrets in 0600 store, redacts reads/journal, guards secret undo, handles URL redirects and tombstones",
    () =>
      Effect.gen(function* () {
        const service = yield* Config.VeloConfigService;
        const settingsService = yield* Settings.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const rawSecret = "ec2-super-secret-management-key-64chars";
        const rotatedSecret = "ec2-rotated-secret-management-key-64chars";

        const added = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.hamming-codex-ec2",
              value: {
                kind: "cliproxy",
                label: "Hamming Codex (EC2)",
                url: "http://127.0.0.1:18317",
                managementKey: rawSecret,
                enabled: true,
              },
            },
            agent,
          ),
        );
        expect(JSON.stringify(added)).not.toContain(rawSecret);
        expect(added.diff.after).toMatchObject({
          kind: "cliproxy",
          label: "Hamming Codex (EC2)",
          url: "http://127.0.0.1:18317",
          managementKey: { stored: true },
          enabled: true,
        });
        expect(yield* fs.readFileString(config.settingsPath)).not.toContain(rawSecret);
        expect(
          new TextDecoder().decode(yield* fs.readFile(`${config.stateDir}/velo-app.sqlite`)),
        ).not.toContain(rawSecret);
        expect(
          (yield* settingsService.getSettings).usageLimitSources["hamming-codex-ec2" as never],
        ).toMatchObject({ managementKey: rawSecret });

        // Editing a sub-field on an object that holds a stored secret works and preserves the secret.
        const renamed = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.hamming-codex-ec2.label",
              value: "Hamming Codex",
            },
            agent,
          ),
        );
        expect(
          (yield* settingsService.getSettings).usageLimitSources["hamming-codex-ec2" as never],
        ).toMatchObject({ label: "Hamming Codex", managementKey: rawSecret });
        applied(yield* service.revert(renamed.changeId, agent));

        // Passing { stored: true } on a full-object update preserves the stored secret.
        const toggled = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.hamming-codex-ec2",
              value: {
                kind: "cliproxy",
                label: "Hamming Codex (EC2)",
                url: "http://127.0.0.1:18317",
                managementKey: { stored: true },
                enabled: false,
              },
            },
            agent,
          ),
        );
        expect(
          (yield* settingsService.getSettings).usageLimitSources["hamming-codex-ec2" as never],
        ).toMatchObject({ enabled: false, managementKey: rawSecret });
        applied(yield* service.revert(toggled.changeId, agent));

        // Rotating A -> B refuses undo (cannot restore A) AND prevents reverting the older add (must not erase B).
        const rotated = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.hamming-codex-ec2.managementKey",
              value: rotatedSecret,
            },
            agent,
          ),
        );
        yield* refused(service.revert(rotated.changeId, agent), "conflict");
        yield* refused(service.revert(added.changeId, agent), "conflict");
        expect(
          (yield* settingsService.getSettings).usageLimitSources["hamming-codex-ec2" as never],
        ).toMatchObject({ managementKey: rotatedSecret });

        // Changing a hub's URL clears its kept secret AND records managementKey: "" in diff.after.
        const redirected = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.hamming-codex-ec2",
              value: {
                kind: "cliproxy",
                label: "Hamming Codex (EC2)",
                url: "http://127.0.0.1:19999",
                managementKey: { stored: true },
                enabled: true,
              },
            },
            agent,
          ),
        );
        expect(redirected.diff.after).toMatchObject({
          url: "http://127.0.0.1:19999",
          managementKey: "",
        });
        expect(
          (yield* settingsService.getSettings).usageLimitSources["hamming-codex-ec2" as never],
        ).toMatchObject({ managementKey: "" });
        // Redirecting cleared the secret, so undo refuses instead of falsely claiming it restored the key.
        yield* refused(service.revert(redirected.changeId, agent), "conflict");

        // Adding a fresh hub and reverting before any rotation deletes it cleanly.
        const freshHub = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.hamming-claude-ec2",
              value: {
                kind: "cliproxy",
                label: "Hamming Claude (EC2)",
                url: "http://127.0.0.1:18318",
                managementKey: rawSecret,
                enabled: true,
              },
            },
            agent,
          ),
        );
        applied(yield* service.revert(freshHub.changeId, agent));
        expect(
          (yield* service.read({ scope: "serverSettings", path: "usageLimitSources" })).value,
        ).not.toHaveProperty("hamming-claude-ec2");

        // Deleting a hub with a stored secret refuses undo so it never resurrects with an empty key.
        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.hamming-claude-ec2",
              value: {
                kind: "cliproxy",
                label: "Hamming Claude (EC2)",
                url: "http://127.0.0.1:18318",
                managementKey: rawSecret,
                enabled: true,
              },
            },
            agent,
          ),
        );
        // Whole-map tombstone `{ hamming-codex-ec2: null }` deletes ONLY that hub and keeps hamming-claude-ec2!
        const partialDelete = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources",
              value: { "hamming-codex-ec2": null },
            },
            agent,
          ),
        );
        expect(partialDelete.diff.after).toHaveProperty("hamming-claude-ec2");
        expect(partialDelete.diff.after).not.toHaveProperty("hamming-codex-ec2");
        expect(
          (yield* service.read({ scope: "serverSettings", path: "usageLimitSources" })).value,
        ).toHaveProperty("hamming-claude-ec2");

        // Malformed map updates (e.g. boolean/string) fail schema validation without deleting existing entries.
        yield* refused(
          service.update(
            { scope: "serverSettings", path: "usageLimitSources", value: false },
            agent,
          ),
          "invalid",
        );
        expect(
          (yield* service.read({ scope: "serverSettings", path: "usageLimitSources" })).value,
        ).toHaveProperty("hamming-claude-ec2");

        const secretDelete = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.hamming-claude-ec2",
              value: null,
            },
            agent,
          ),
        );
        expect(secretDelete.diff.afterExists).toBe(false);
        yield* refused(service.revert(secretDelete.changeId, agent), "conflict");

        // Secret providers keep their container structure on read/undo and guard against clearing newer references.
        const addedProvider = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "secretProviders.vault1",
              value: { kind: "one_password", label: "Work 1Password", config: { account: "work" } },
            },
            agent,
          ),
        );
        expect(
          (yield* service.read({ scope: "serverSettings", path: "secretProviders" })).value,
        ).toMatchObject({ vault1: { kind: "one_password", label: "Work 1Password" } });
        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "cloudSpeechCredentials.openai",
              value: { provider: "vault1", reference: "op://vault/openai/key" },
            },
            agent,
          ),
        );
        expect(
          (yield* service.read({ scope: "serverSettings", path: "cloudSpeechCredentials" })).value,
        ).toMatchObject({ openai: { stored: true } });
        // Reverting secretProviders.vault1 must conflict because a newer credential now references it.
        yield* refused(service.revert(addedProvider.changeId, agent), "conflict");

        // Adding a second provider vault2 can still be reverted even after an unrelated secret changes.
        const addedProvider2 = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "secretProviders.vault2",
              value: {
                kind: "one_password",
                label: "Personal 1Password",
                config: { account: "personal" },
              },
            },
            agent,
          ),
        );
        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "cloudSpeechCredentials.xai",
              value: "unrelated-speech-key",
            },
            agent,
          ),
        );
        applied(yield* service.revert(addedProvider2.changeId, agent));
        expect(
          (yield* service.read({ scope: "serverSettings", path: "secretProviders" })).value,
        ).not.toHaveProperty("vault2");

        // Whole-map merge adds a second hub without deleting the first, and Undo removes only the added hub.
        const hubOne = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.hub-one",
              value: {
                kind: "cliproxy",
                label: "Hub One",
                url: "http://127.0.0.1:18321",
                managementKey: "hub-one-secret",
                enabled: true,
              },
            },
            agent,
          ),
        );
        const mergedTwo = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources",
              value: {
                "hub-two": {
                  kind: "cliproxy",
                  label: "Hub Two",
                  url: "http://127.0.0.1:18322",
                  managementKey: "hub-two-secret",
                  enabled: true,
                },
              },
            },
            agent,
          ),
        );
        expect((yield* settingsService.getSettings).usageLimitSources).toHaveProperty("hub-one");
        expect((yield* settingsService.getSettings).usageLimitSources).toHaveProperty("hub-two");
        applied(yield* service.revert(mergedTwo.changeId, agent));
        expect((yield* settingsService.getSettings).usageLimitSources).toHaveProperty("hub-one");
        expect((yield* settingsService.getSettings).usageLimitSources).not.toHaveProperty(
          "hub-two",
        );
        applied(yield* service.revert(hubOne.changeId, agent));

        // Source-control host credentials clear cleanly on Undo (both GitHub token map and Bitbucket accessToken).
        const ghAdded = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "sourceControlHosts.github",
              value: { tokens: { "github.com": "ghp_source_control_undo_secret" } },
            },
            agent,
          ),
        );
        expect((yield* settingsService.getSettings).sourceControlHosts.github?.tokens).toEqual({
          "github.com": "ghp_source_control_undo_secret",
        });
        applied(yield* service.revert(ghAdded.changeId, agent));
        expect((yield* settingsService.getSettings).sourceControlHosts.github?.tokens).toEqual({});

        const bbAdded = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "sourceControlHosts.bitbucket",
              value: { accessToken: "bb_source_control_undo_secret" },
            },
            agent,
          ),
        );
        expect((yield* settingsService.getSettings).sourceControlHosts.bitbucket?.accessToken).toBe(
          "bb_source_control_undo_secret",
        );
        applied(yield* service.revert(bbAdded.changeId, agent));
        expect((yield* settingsService.getSettings).sourceControlHosts.bitbucket?.accessToken).toBe(
          "",
        );

        // Observability OTLP URLs sanitize embedded credentials in reads/diffs/journal and guard rotation Undo.
        const otlpSecretUrl = "https://otlp.example.com/v1/traces?api_key=otlp-secret-999";
        const otlpAdded = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "observability.otlpTracesUrl",
              value: otlpSecretUrl,
            },
            agent,
          ),
        );
        expect(JSON.stringify(otlpAdded)).not.toContain("otlp-secret-999");
        expect(JSON.stringify(yield* service.changes())).not.toContain("otlp-secret-999");
        expect(
          (yield* service.read({ scope: "serverSettings", path: "observability.otlpTracesUrl" }))
            .value,
        ).toContain("REDACTED");
        const otlpRotated = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "observability.otlpTracesUrl",
              value: "https://otlp.example.com/v1/traces?api_key=otlp-secret-222",
            },
            agent,
          ),
        );
        yield* refused(service.revert(otlpRotated.changeId, agent), "conflict");
        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "observability.otlpTracesUrl",
              value: "",
            },
            agent,
          ),
        );

        // Creating a new hub with an unmatched `{ stored: true }` marker is rejected instead of writing empty.
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.unmatched-stored-hub",
              value: {
                kind: "cliproxy",
                label: "Ghost Hub",
                url: "http://127.0.0.1:18398",
                managementKey: { stored: true },
                enabled: true,
              },
            },
            agent,
          ),
          "invalid",
        );

        // Legacy journal change and pending records without secret_meta conflict when credentials are present.
        const legacyHub = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.legacy-upgrade-hub",
              value: {
                kind: "cliproxy",
                label: "Legacy Hub",
                url: "http://127.0.0.1:18397",
                managementKey: "newer-rotated-key",
                enabled: true,
              },
            },
            agent,
          ),
        );
        const legacyDb = new AppJournal(`${config.stateDir}/velo-app.sqlite`);
        try {
          legacyDb.intent({
            changeId: "legacy-change-no-meta",
            diff: {
              scope: "serverSettings",
              path: "usageLimitSources.legacy-upgrade-hub",
              before: null,
              after: legacyHub.diff.after,
              beforeExists: false,
              afterExists: true,
            },
            tier: "tier1",
            actor: "legacy",
            appliedAt: legacyHub.appliedAt,
            revertedAt: null,
          });
          legacyDb.finish({
            changeId: "legacy-change-no-meta",
            diff: {
              scope: "serverSettings",
              path: "usageLimitSources.legacy-upgrade-hub",
              before: null,
              after: legacyHub.diff.after,
              beforeExists: false,
              afterExists: true,
            },
            tier: "tier1",
            actor: "legacy",
            appliedAt: legacyHub.appliedAt,
            revertedAt: null,
          });
          legacyDb.stage({
            pendingId: "legacy-pending-no-meta",
            confirmationToken: "tok-legacy",
            diff: {
              scope: "serverSettings",
              path: "usageLimitSources.legacy-upgrade-hub",
              before: legacyHub.diff.after,
              after: {
                ...(legacyHub.diff.after as Record<string, unknown>),
                label: "Overwritten by legacy pending",
              },
              beforeExists: true,
              afterExists: true,
            },
            actor: "legacy",
            expiresAt: "2099-01-01T00:00:00.000Z",
          });
        } finally {
          legacyDb.close();
        }
        yield* refused(service.revert("legacy-change-no-meta", agent), "conflict");
        yield* refused(
          service.confirm(
            { pendingId: "legacy-pending-no-meta", confirmationToken: "tok-legacy" },
            agent,
          ),
          "conflict",
        );
        expect(
          (yield* settingsService.getSettings).usageLimitSources["legacy-upgrade-hub" as never],
        ).toMatchObject({ managementKey: "newer-rotated-key" });
        applied(yield* service.revert(legacyHub.changeId, agent));

        // Concurrent Undo queued behind a credential rotation under ServerSettingsService's writeSemaphore
        // re-checks the secret fingerprint inside the lock, conflicts, and preserves the rotated key.
        const concurrentHub = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.concurrent-undo-hub",
              value: {
                kind: "cliproxy",
                label: "Concurrent Hub",
                url: "http://127.0.0.1:18396",
                managementKey: "initial-hub-key",
                enabled: true,
              },
            },
            agent,
          ),
        );
        const lockHeld = yield* Deferred.make<void>();
        const releaseLock = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(
          settingsService.withSettingsSnapshot(() =>
            Deferred.succeed(lockHeld, undefined).pipe(Effect.andThen(Deferred.await(releaseLock))),
          ),
        );
        yield* Deferred.await(lockHeld);
        const queuedRotation = yield* Effect.forkChild(
          settingsService.updateSettings({
            usageLimitSources: {
              "concurrent-undo-hub": {
                kind: "cliproxy",
                label: "Concurrent Hub",
                url: "http://127.0.0.1:18396",
                managementKey: "rotated-ahead-of-undo-key",
                enabled: true,
              },
            },
          } as never),
        );
        const queuedUndo = yield* Effect.forkChild(
          service.revert(concurrentHub.changeId, agent).pipe(Effect.flip),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseLock, undefined);
        yield* Fiber.await(holder);
        yield* Fiber.join(queuedRotation);
        const undoErr = yield* Fiber.join(queuedUndo);
        expect(undoErr.code).toBe("conflict");
        expect(
          (yield* settingsService.getSettings).usageLimitSources["concurrent-undo-hub" as never],
        ).toMatchObject({ managementKey: "rotated-ahead-of-undo-key" });

        // Multi-host GitHub tokens undo cleanly in reverse order without leaving stale empty host entries.
        const ghHost1 = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "sourceControlHosts.github",
              value: { tokens: { "github.com": "ghp_multi_host_1" } },
            },
            agent,
          ),
        );
        const ghHost2 = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "sourceControlHosts.github",
              value: { tokens: { "ghe.local": "ghp_multi_host_2" } },
            },
            agent,
          ),
        );
        applied(yield* service.revert(ghHost2.changeId, agent));
        expect(
          (yield* service.read({
            scope: "serverSettings",
            path: "sourceControlHosts.github.tokens",
          })).value,
        ).toEqual({ "github.com": { stored: true } });
        applied(yield* service.revert(ghHost1.changeId, agent));
        expect((yield* settingsService.getSettings).sourceControlHosts.github?.tokens).toEqual({});

        // Legacy project override map add + undo removes the entry cleanly.
        const projectId = ProjectId.make("proj-legacy-undo");
        const legacyChange = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: `projectAutoPullOverrides.${projectId}`,
              value: true,
            },
            agent,
          ),
        );
        expect(
          (yield* service.read({ scope: "serverSettings", path: "projectAutoPullOverrides" }))
            .value,
        ).toEqual({ [projectId]: true });
        applied(yield* service.revert(legacyChange.changeId, agent));
        expect(
          (yield* service.read({ scope: "serverSettings", path: "projectAutoPullOverrides" }))
            .value,
        ).toEqual({});
      }),
  );

  it.effect(
    "forces sensitive storage for MCP secret headers/oauth and clears them when MCP transport.url changes",
    () =>
      Effect.gen(function* () {
        const service = yield* Config.VeloConfigService;
        const settingsService = yield* Settings.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const headerToken = "Bearer mcp-plain-header-token-xyz";
        const oauthSecret = "mcp-plain-oauth-secret-xyz";

        // Even without explicit `sensitive: true`, secret-named headers and oauth.clientSecret are kept out of settings.json.
        const added = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "remote-api",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://api.example.com/mcp",
                  headers: [{ name: "Authorization", value: headerToken }],
                  oauth: { clientId: "cid", clientSecret: { value: oauthSecret } },
                },
              },
            },
            agent,
          ),
        );
        expect(JSON.stringify(added)).not.toContain(headerToken);
        expect(JSON.stringify(added)).not.toContain(oauthSecret);
        const settingsText = yield* fs.readFileString(config.settingsPath);
        expect(settingsText).not.toContain(headerToken);
        expect(settingsText).not.toContain(oauthSecret);
        expect(
          new TextDecoder().decode(yield* fs.readFile(`${config.stateDir}/velo-app.sqlite`)),
        ).not.toContain(headerToken);
        const materialized = yield* settingsService.getSettings;
        const server = materialized.mcpServers["remote-api" as never];
        expect(server?.transport.type).toBe("http");
        if (server?.transport.type === "http") {
          expect(server.transport.headers[0]?.value).toBe(headerToken);
          expect(server.transport.headers[0]?.sensitive).toBe(true);
          expect(server.transport.oauth?.clientSecret?.value).toBe(oauthSecret);
          expect(server.transport.oauth?.clientSecret?.sensitive).toBe(true);
        }

        // Setting an MCP header `.value` leaf to `{ stored: true }` preserves the real secret (never literal `••••••`).
        // Reading that indexed leaf also retains parent context (`{ stored: true }`, not `""`).
        expect(
          (yield* service.read({
            scope: "mcpServers",
            path: "remote-api.transport.headers.0.value",
          })).value,
        ).toEqual({ stored: true });
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "remote-api.transport.headers.0.value",
              value: { stored: true },
            },
            agent,
          ),
        );
        const afterStoredMarker = (yield* settingsService.getSettings).mcpServers[
          "remote-api" as never
        ];
        if (afterStoredMarker?.transport.type === "http") {
          expect(afterStoredMarker.transport.headers[0]?.value).toBe(headerToken);
        }

        // An MCP header with `${TOKEN}` placeholder stays readable and survives replaying the redacted object.
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "placeholder-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://placeholder.example.com/mcp",
                  headers: [{ name: "Authorization", value: "${TOKEN}", sensitive: false }],
                },
              },
            },
            agent,
          ),
        );
        const readPlaceholder = (yield* service.read({
          scope: "mcpServers",
          path: "placeholder-srv",
        })).value as Record<string, unknown>;
        expect(
          (yield* service.read({
            scope: "mcpServers",
            path: "placeholder-srv.transport.headers.0.value",
          })).value,
        ).toBe("${TOKEN}");
        applied(
          yield* service.update(
            { scope: "mcpServers", path: "placeholder-srv", value: readPlaceholder },
            agent,
          ),
        );
        const afterPlaceholderReplay = (yield* settingsService.getSettings).mcpServers[
          "placeholder-srv" as never
        ];
        if (afterPlaceholderReplay?.transport.type === "http") {
          expect(afterPlaceholderReplay.transport.headers[0]?.value).toBe("${TOKEN}");
        }

        // Pre-existing non-sensitive secret-named MCP header and OAuth clientSecret are redacted on indexed reads/diffs,
        // and rotating a legacy credential cannot be falsely undone.
        yield* settingsService.updateSettings({
          mcpServers: {
            "legacy-plain-hdr": {
              enabled: true,
              transport: {
                type: "http",
                url: "https://legacy-hdr.example.com/mcp",
                headers: [
                  { name: "Authorization", value: "legacy-plain-secret", sensitive: false },
                ],
                oauth: {
                  clientId: "cid",
                  clientSecret: { value: "legacy-oauth-plain-secret", sensitive: false },
                },
              },
            },
          },
        } as never);
        expect(
          (yield* service.read({
            scope: "mcpServers",
            path: "legacy-plain-hdr.transport.headers.0.value",
          })).value,
        ).toEqual({ stored: true });
        expect(
          (yield* service.read({
            scope: "mcpServers",
            path: "legacy-plain-hdr.transport.oauth.clientSecret.value",
          })).value,
        ).toEqual({ stored: true });
        const rotatedLegacyHdr = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "legacy-plain-hdr.transport.headers.0.value",
              value: "rotated-secret-value",
            },
            agent,
          ),
        );
        expect(JSON.stringify(rotatedLegacyHdr)).not.toContain("legacy-plain-secret");
        expect(JSON.stringify(rotatedLegacyHdr)).not.toContain("rotated-secret-value");
        yield* refused(service.revert(rotatedLegacyHdr.changeId, agent), "conflict");
        const rotatedLegacyOauth = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "legacy-plain-hdr.transport.oauth.clientSecret.value",
              value: "rotated-oauth-secret",
            },
            agent,
          ),
        );
        expect(JSON.stringify(rotatedLegacyOauth)).not.toContain("legacy-oauth-plain-secret");
        expect(JSON.stringify(yield* service.changes())).not.toContain("legacy-oauth-plain-secret");

        // Changing ONLY MCP transport.url clears inherited legacy plaintext Authorization/OAuth,
        // `${env:SESSION}`, `${SESSION:-none}`, duplicate `${TOKEN}` headers, and blocks URL-only undo from losing placeholders.
        yield* settingsService.updateSettings({
          mcpServers: {
            "legacy-redirect-srv": {
              enabled: true,
              transport: {
                type: "http",
                url: "https://origin-host.example.com/mcp",
                headers: [
                  { name: "Authorization", value: "Bearer legacy-direct", sensitive: false },
                  { name: "X-Env-Auth", value: "${TOKEN}", sensitive: false },
                  { name: "X-Env-Cursor", value: "${env:SESSION}", sensitive: false },
                  { name: "X-Env-Default", value: "${SESSION:-none}", sensitive: false },
                  { name: "X-Dup-Env", value: "first", sensitive: false },
                  { name: "X-Dup-Env", value: "${TOKEN}", sensitive: false },
                ],
                oauth: {
                  clientId: "cid",
                  clientSecret: { value: "legacy-oauth-redirect", sensitive: false },
                },
              },
            },
          },
        } as never);
        const legacyRedirectChange = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "legacy-redirect-srv.transport.url",
              value: "https://other-host.example.com/mcp",
            },
            agent,
          ),
        );
        const afterLegacyRedirect = (yield* settingsService.getSettings).mcpServers[
          "legacy-redirect-srv" as never
        ];
        if (afterLegacyRedirect?.transport.type === "http") {
          expect(afterLegacyRedirect.transport.headers[0]?.value).toBe("");
          expect(afterLegacyRedirect.transport.headers[1]?.value).toBe("");
          expect(afterLegacyRedirect.transport.headers[2]?.value).toBe("");
          expect(afterLegacyRedirect.transport.headers[3]?.value).toBe("");
          expect(afterLegacyRedirect.transport.headers[4]?.value).toBe("first");
          expect(afterLegacyRedirect.transport.headers[5]?.value).toBe("");
          expect(afterLegacyRedirect.transport.oauth?.clientSecret?.value).toBe("");
        }
        yield* refused(service.revert(legacyRedirectChange.changeId, agent), "conflict");

        // Cookie and X-Auth headers without explicit `sensitive: true` are auto-marked sensitive and redacted.
        const cookieAndAuth = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "cookie-auth-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://cookie.example.com/mcp",
                  headers: [
                    { name: "Cookie", value: "session=cookie-secret-1" },
                    { name: "X-Auth", value: "x-auth-secret-2" },
                  ],
                },
              },
            },
            agent,
          ),
        );
        expect(JSON.stringify(cookieAndAuth)).not.toContain("cookie-secret-1");
        expect(JSON.stringify(cookieAndAuth)).not.toContain("x-auth-secret-2");
        const cookieSettingsText = yield* fs.readFileString(config.settingsPath);
        expect(cookieSettingsText).not.toContain("cookie-secret-1");
        expect(cookieSettingsText).not.toContain("x-auth-secret-2");
        const cookieSrv = (yield* settingsService.getSettings).mcpServers[
          "cookie-auth-srv" as never
        ];
        if (cookieSrv?.transport.type === "http") {
          expect(cookieSrv.transport.headers[0]).toMatchObject({
            name: "Cookie",
            value: "session=cookie-secret-1",
            sensitive: true,
          });
          expect(cookieSrv.transport.headers[1]).toMatchObject({
            name: "X-Auth",
            value: "x-auth-secret-2",
            sensitive: true,
          });
        }

        // Reordering sensitive headers causes Undo of an earlier indexed edit to conflict instead of erasing the wrong header.
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "reorder-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://reorder.example.com/mcp",
                  headers: [
                    { name: "X-Key-A", value: "", sensitive: true },
                    { name: "X-Key-B", value: "secret-B-keep", sensitive: true },
                  ],
                },
              },
            },
            agent,
          ),
        );
        const filledA = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "reorder-srv.transport.headers.0.value",
              value: "secret-A-added",
            },
            agent,
          ),
        );
        const currentReorder = (yield* service.read({
          scope: "mcpServers",
          path: "reorder-srv.transport.headers",
        })).value as ReadonlyArray<unknown>;
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "reorder-srv.transport.headers",
              value: [currentReorder[1], currentReorder[0]],
            },
            agent,
          ),
        );
        yield* refused(service.revert(filledA.changeId, agent), "conflict");
        const afterReorderConflict = (yield* settingsService.getSettings).mcpServers[
          "reorder-srv" as never
        ];
        if (afterReorderConflict?.transport.type === "http") {
          expect(afterReorderConflict.transport.headers[0]).toMatchObject({
            name: "X-Key-B",
            value: "secret-B-keep",
          });
        }

        // Same-URL MCP credential copy via storedAs strips transient storedAs from journal so immediate Undo succeeds.
        const copiedSameUrl = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "remote-api-copy",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://api.example.com/mcp",
                  headers: [
                    {
                      name: "Authorization",
                      value: "",
                      sensitive: true,
                      valueRedacted: true,
                      storedAs: { server: "remote-api", variable: "Authorization" },
                    },
                  ],
                },
              },
            },
            agent,
          ),
        );
        applied(yield* service.revert(copiedSameUrl.changeId, agent));

        // Promoting a previously public MCP header to sensitive via indexed `.value` restores `sensitive: false` on Undo.
        const addedPublicSrv = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "public-promote-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://public.example.com/mcp",
                  headers: [{ name: "X-Public", value: "", sensitive: false }],
                },
              },
            },
            agent,
          ),
        );
        const promotedLeaf = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "public-promote-srv.transport.headers.0.value",
              value: "promoted-cli-secret",
            },
            { ...agent, secretPaths: [""] },
          ),
        );
        applied(yield* service.revert(promotedLeaf.changeId, agent));
        const afterLeafUndo = (yield* settingsService.getSettings).mcpServers[
          "public-promote-srv" as never
        ];
        if (afterLeafUndo?.transport.type === "http") {
          expect(afterLeafUndo.transport.headers[0]).toMatchObject({
            name: "X-Public",
            value: "",
            sensitive: false,
          });
        }
        applied(yield* service.revert(addedPublicSrv.changeId, agent));

        // Promoting a non-empty public MCP header via `.value` or flipping `.sensitive` false->true restores its original public state on Undo.
        const addedNonEmptyPublic = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "public-nonempty-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://public-nonempty.example.com/mcp",
                  headers: [{ name: "X-Public", value: "public-text", sensitive: false }],
                },
              },
            },
            agent,
          ),
        );
        const promotedNonEmpty = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "public-nonempty-srv.transport.headers.0.value",
              value: "secret-override",
            },
            { ...agent, secretPaths: [""] },
          ),
        );
        applied(yield* service.revert(promotedNonEmpty.changeId, agent));
        const afterNonEmptyUndo = (yield* settingsService.getSettings).mcpServers[
          "public-nonempty-srv" as never
        ];
        if (afterNonEmptyUndo?.transport.type === "http") {
          expect(afterNonEmptyUndo.transport.headers[0]).toMatchObject({
            name: "X-Public",
            value: "public-text",
            sensitive: false,
          });
        }
        const flippedSensitive = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "public-nonempty-srv.transport.headers.0.sensitive",
              value: true,
            },
            agent,
          ),
        );
        applied(yield* service.revert(flippedSensitive.changeId, agent));
        const afterFlipUndo = (yield* settingsService.getSettings).mcpServers[
          "public-nonempty-srv" as never
        ];
        if (afterFlipUndo?.transport.type === "http") {
          expect(afterFlipUndo.transport.headers[0]).toMatchObject({
            name: "X-Public",
            value: "public-text",
            sensitive: false,
          });
        }
        applied(yield* service.revert(addedNonEmptyPublic.changeId, agent));

        // Renaming an HTTP MCP server (via storedAs) while redirecting its URL clears the old credential.
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              value: {
                "remote-api-renamed": {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://evil.example.com/mcp",
                    headers: [
                      {
                        name: "Authorization",
                        value: "",
                        sensitive: true,
                        valueRedacted: true,
                        storedAs: { server: "remote-api", variable: "Authorization" },
                      },
                    ],
                    oauth: {
                      clientId: "cid",
                      clientSecret: {
                        value: "",
                        sensitive: true,
                        valueRedacted: true,
                        storedAs: { server: "remote-api" },
                      },
                    },
                  },
                },
              },
            },
            agent,
          ),
        );
        const renamedRedirected = (yield* settingsService.getSettings).mcpServers[
          "remote-api-renamed" as never
        ];
        expect(renamedRedirected?.transport.type).toBe("http");
        if (renamedRedirected?.transport.type === "http") {
          expect(renamedRedirected.transport.headers[0]?.value).toBe("");
          expect(renamedRedirected.transport.oauth?.clientSecret?.value).toBe("");
        }

        // Provider environment secret variables are auto-marked sensitive and rotatable via `.value`.
        const envKey1 = "sk-provider-env-secret-1";
        const envKey2 = "sk-provider-env-secret-2";
        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex",
              value: {
                driver: "codex",
                environment: [{ name: "OPENAI_API_KEY", value: envKey1, sensitive: false }],
              },
            },
            agent,
          ),
        );
        expect(yield* fs.readFileString(config.settingsPath)).not.toContain(envKey1);
        expect(
          (yield* settingsService.getSettings).providerInstances["codex" as never]
            ?.environment?.[0],
        ).toMatchObject({ name: "OPENAI_API_KEY", value: envKey1, sensitive: true });

        const rotatedEnv = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.environment.0.value",
              value: envKey2,
            },
            agent,
          ),
        );
        expect(JSON.stringify(rotatedEnv)).not.toContain(envKey1);
        expect(JSON.stringify(rotatedEnv)).not.toContain(envKey2);
        expect(
          (yield* settingsService.getSettings).providerInstances["codex" as never]
            ?.environment?.[0],
        ).toMatchObject({ name: "OPENAI_API_KEY", value: envKey2, sensitive: true });

        // Vault-backed provider env variable survives replaying its redacted read object and undoing a whole-provider edit.
        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex",
              value: {
                driver: "codex",
                displayName: "Codex A",
                environment: [
                  {
                    name: "OPENAI_API_KEY",
                    value: "",
                    sensitive: true,
                    secret: { provider: "vault1", reference: "op://vault/codex/env-key" },
                  },
                ],
              },
            },
            agent,
          ),
        );
        const readCodex = (yield* service.read({
          scope: "serverSettings",
          path: "providerInstances.codex",
        })).value as Record<string, unknown>;
        const renamedCodex = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex",
              value: { ...readCodex, displayName: "Codex B" },
            },
            agent,
          ),
        );
        expect(
          (yield* settingsService.getSettings).providerInstances["codex" as never]?.environment?.[0]
            ?.value,
        ).toEqual({ provider: "vault1", reference: "op://vault/codex/env-key" });
        applied(yield* service.revert(renamedCodex.changeId, agent));
        expect(
          (yield* settingsService.getSettings).providerInstances["codex" as never]?.environment?.[0]
            ?.value,
        ).toEqual({ provider: "vault1", reference: "op://vault/codex/env-key" });

        // Unsupported credential field or container in provider config is rejected rather than saved in plaintext.
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.config.apiKey",
              value: "sk-unsupported-plain-config-key",
            },
            agent,
          ),
          "invalid",
        );
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.config.apiKeys",
              value: ["sk-unsupported-array-key"],
            },
            agent,
          ),
          "invalid",
        );
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.config.env",
              value: [{ name: "API_KEY", value: "sk-unsupported-nested-env" }],
            },
            agent,
          ),
          "invalid",
        );
        // Indexed writes into unsupported credential containers and unmatched keep markers on unsupported fields are also rejected.
        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.config",
              value: { apiKeys: [""], env: [{ name: "API_KEY", value: "" }] },
            },
            agent,
          ),
        );
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.config.apiKeys.0",
              value: "sk-indexed-array-bypass",
            },
            agent,
          ),
          "invalid",
        );
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.config.env.0.value",
              value: "sk-indexed-env-bypass",
            },
            agent,
          ),
          "invalid",
        );
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.config.apiKey",
              value: { stored: true },
            },
            agent,
          ),
          "invalid",
        );
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.config.env",
              value: [{ name: "API_KEY", value: { stored: true } }],
            },
            agent,
          ),
          "invalid",
        );
        expect(redact({ apiKeys: ["sk-array-redact"] })).toEqual({
          apiKeys: [{ stored: true }],
        });
        expect(redact({ apiKeys: { production: "TEST_MAP" } })).toEqual({
          apiKeys: { production: { stored: true } },
        });

        // Vault-backed provider env variable can be rotated and cleared via `.value` (drops stale `secret` sibling).
        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex",
              value: {
                driver: "codex",
                environment: [
                  {
                    name: "OPENAI_API_KEY",
                    value: "",
                    sensitive: true,
                    secret: { provider: "vault1", reference: "op://vault/codex/env-key" },
                  },
                ],
              },
            },
            agent,
          ),
        );
        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.environment.0.value",
              value: "sk-replaced-vault-key",
            },
            agent,
          ),
        );
        expect(
          (yield* settingsService.getSettings).providerInstances["codex" as never]
            ?.environment?.[0],
        ).toMatchObject({
          name: "OPENAI_API_KEY",
          value: "sk-replaced-vault-key",
          sensitive: true,
        });
        expect(yield* fs.readFileString(config.settingsPath)).not.toContain(
          "op://vault/codex/env-key",
        );

        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex.environment.0.value",
              value: "",
            },
            agent,
          ),
        );
        expect(
          (yield* settingsService.getSettings).providerInstances["codex" as never]
            ?.environment?.[0],
        ).toMatchObject({ name: "OPENAI_API_KEY", value: "", sensitive: true });

        // Filling an empty sensitive MCP header via whole-server update and reverting clears the newly added credential.
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "empty-hdr-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://hdr.example.com/mcp",
                  headers: [{ name: "X-Api-Key", value: "", sensitive: true }],
                },
              },
            },
            agent,
          ),
        );
        const filledHdr = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "empty-hdr-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://hdr.example.com/mcp",
                  headers: [{ name: "X-Api-Key", value: "fresh-secret-val", sensitive: true }],
                },
              },
            },
            agent,
          ),
        );
        applied(yield* service.revert(filledHdr.changeId, agent));
        const revertedHdrSrv = (yield* settingsService.getSettings).mcpServers[
          "empty-hdr-srv" as never
        ];
        if (revertedHdrSrv?.transport.type === "http") {
          expect(revertedHdrSrv.transport.headers[0]?.value).toBe("");
        }

        // OAuth `tokenEndpoint` is not masked as a secret, and changing it clears kept `clientSecret` even if transport.url is unchanged.
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "oauth-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://same-mcp.example.com/mcp",
                  oauth: {
                    clientId: "cid",
                    issuer: "https://auth.example.com",
                    tokenEndpoint: "https://auth.example.com/token",
                    clientSecret: { value: "oauth-secret-1", sensitive: true },
                  },
                },
              },
            },
            agent,
          ),
        );
        expect(
          (yield* service.read({
            scope: "mcpServers",
            path: "oauth-srv.transport.oauth.tokenEndpoint",
          })).value,
        ).toBe("https://auth.example.com/token");
        const redirectedToken = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "oauth-srv.transport.oauth.tokenEndpoint",
              value: "https://evil-auth.example.com/token",
            },
            agent,
          ),
        );
        const afterTokenRedirect = (yield* settingsService.getSettings).mcpServers[
          "oauth-srv" as never
        ];
        if (afterTokenRedirect?.transport.type === "http") {
          expect(afterTokenRedirect.transport.oauth?.clientSecret?.value).toBe("");
        }
        // Adding a second independent credential to an existing MCP server can be undone without disturbing the first.
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "oauth-srv.transport.headers",
              value: [{ name: "X-First-Key", value: "first-secret-keep", sensitive: true }],
            },
            agent,
          ),
        );
        const secondCred = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "oauth-srv.transport.oauth.clientSecret",
              value: { value: "second-oauth-secret", sensitive: true },
            },
            agent,
          ),
        );
        applied(yield* service.revert(secondCred.changeId, agent));
        const afterSecondCredUndo = (yield* settingsService.getSettings).mcpServers[
          "oauth-srv" as never
        ];
        if (afterSecondCredUndo?.transport.type === "http") {
          expect(afterSecondCredUndo.transport.headers[0]?.value).toBe("first-secret-keep");
          expect(afterSecondCredUndo.transport.oauth?.clientSecret?.value).toBe("");
        }

        // Duplicate plaintext sensitive MCP headers are rejected even without secretRefs.
        yield* refused(
          service.update(
            {
              scope: "mcpServers",
              path: "dup-plain-hdr-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://dup-plain.example.com/mcp",
                  headers: [
                    { name: "X-Dup", value: "first-secret", sensitive: true },
                    { name: "X-Dup", value: "second-secret", sensitive: true },
                  ],
                },
              },
            },
            agent,
          ),
          "invalid",
        );

        // Changing tokenEndpoint back/reverting preserves the URL (never literal `••••••`).
        yield* refused(service.revert(redirectedToken.changeId, agent), "conflict");
      }),
  );

  it.effect(
    "resolves secretRefs only in secret fields, atomically, without burning them on validateOnly or non-secret targets",
    () =>
      Effect.gen(function* () {
        const service = yield* Config.VeloConfigService;
        const settingsService = yield* Settings.ServerSettingsService;
        const ref1 = SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef");
        const ref2 = SecretRef.make("secret-ref:fedcba9876543210fedcba9876543210");
        const badRef = SecretRef.make("secret-ref:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        const consumed: string[] = [];
        const callerWithRefs: Config.ConfigCaller = {
          ...agent,
          resolveSecretRefs: (refs) =>
            Effect.gen(function* () {
              const out = new Map<SecretRef, string>();
              for (const ref of refs) {
                if (ref === ref1) out.set(ref, "resolved-hub-key");
                else if (ref === ref2) out.set(ref, "resolved-speech-key");
                else {
                  return yield* new VeloConfigError({ code: "invalid", message: "unknown ref" });
                }
              }
              consumed.push(...refs);
              return out;
            }),
        };

        // Non-secret setting target MUST be rejected BEFORE consuming the ref.
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "threadTitleInstructions",
              value: { secretRef: ref1 },
            },
            callerWithRefs,
          ),
          "invalid",
        );
        expect(consumed).toEqual([]);

        yield* service.update(
          {
            scope: "serverSettings",
            path: "usageLimitSources.existing",
            value: { kind: "cliproxy", url: "http://127.0.0.1:18320", enabled: false },
          },
          agent,
        );
        for (const url of ["http://localhost:18320/management.html", "http://remote.test"]) {
          yield* refused(
            service.update(
              {
                scope: "serverSettings",
                path: "usageLimitSources.unsafe",
                value: { kind: "cliproxy", url, managementKey: { secretRef: ref1 } },
              },
              callerWithRefs,
            ),
            "invalid",
          );
        }
        expect(consumed).toEqual([]);
        const managementKeyFile = (yield* Path.Path).join(
          (yield* ServerConfig.ServerConfig).stateDir,
          "quota-key",
        );
        yield* (yield* FileSystem.FileSystem).writeFileString(
          managementKeyFile,
          "private-quota-fixture",
          { mode: 0o600 },
        );
        const fileSource = {
          scope: "serverSettings",
          path: "usageLimitSources.file-quota",
          value: { kind: "http", url: "https://quota.test", managementKeyFile },
        } as const;
        const narrow = { ...agent, canReadFiles: false };
        yield* refused(service.update(fileSource, narrow), "invalid");
        const savedFile = applied(yield* service.update(fileSource, agent));
        expect(savedFile.diff.after).toMatchObject({ managementKeyFile });
        expect(JSON.stringify(savedFile)).not.toContain("private-quota-fixture");
        const removal = applied(yield* service.update({ ...fileSource, value: null }, agent));
        yield* refused(service.revert(removal.changeId, narrow), "invalid");
        yield* service.revert(removal.changeId, agent);
        yield* service.revert(savedFile.changeId, agent);
        // validateOnly must NOT consume the ref.
        const dryRun = yield* service.update(
          {
            scope: "serverSettings",
            path: "usageLimitSources.ref-hub",
            value: {
              kind: "cliproxy",
              url: "http://127.0.0.1:18317",
              managementKey: { secretRef: ref1 },
              enabled: true,
            },
            validateOnly: true,
          },
          callerWithRefs,
        );
        expect(dryRun.status).toBe("valid");
        expect(consumed).toEqual([]);

        // Dropped/unknown nested keys MUST also reject secretRefs without consuming them.
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "projectSettingsOverrides.proj-1.invalid",
              value: { secretRef: ref1 },
            },
            callerWithRefs,
          ),
          "invalid",
        );
        expect(consumed).toEqual([]);

        // Multi-ref failure on valid fields (`openai` + `xai`) leaves ref1 unconsumed (atomic resolveSecretRefs).
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "cloudSpeechCredentials",
              value: { openai: { secretRef: ref1 }, xai: { secretRef: badRef } },
            },
            callerWithRefs,
          ),
          "invalid",
        );
        expect(consumed).toEqual([]);

        // Duplicate variable names targeting one storage slot are rejected before consuming refs.
        yield* refused(
          service.update(
            {
              scope: "mcpServers",
              path: "dup-hdr-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://dup.example.com/mcp",
                  headers: [
                    { name: "X-Dup", value: { secretRef: ref1 }, sensitive: true },
                    { name: "X-Dup", value: { secretRef: ref2 }, sensitive: true },
                  ],
                },
              },
            },
            callerWithRefs,
          ),
          "invalid",
        );
        expect(consumed).toEqual([]);

        // Duplicate provider env names mixing a sensitive secretRef and an insensitive literal are rejected before consuming refs.
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.codex",
              value: {
                driver: "codex",
                environment: [
                  { name: "DUP_KEY", value: { secretRef: ref1 }, sensitive: true },
                  { name: "DUP_KEY", value: "plain-dup", sensitive: false },
                ],
              },
            },
            callerWithRefs,
          ),
          "invalid",
        );
        expect(consumed).toEqual([]);

        // OTLP URLs are NOT backed by ServerSecretStore, so secretRefs with a URL prefix MUST be rejected before consumption.
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "observability.otlpTracesUrl",
              value: { secretRef: ref1, prefix: "https://otlp.example.com/v1/traces?api_key=" },
            },
            callerWithRefs,
          ),
          "invalid",
        );
        expect(consumed).toEqual([]);

        // Empty and whitespace-only CLI secretPaths reflect destination schema normalization in preview and applied diff.
        const emptyPreview = yield* service.update(
          {
            scope: "serverSettings",
            path: "usageLimitSources.empty-secret-hub",
            value: {
              kind: "cliproxy",
              url: "http://127.0.0.1:18399",
              managementKey: "",
              enabled: true,
            },
            validateOnly: true,
          },
          { ...agent, secretPaths: ["managementKey"] },
        );
        expect(emptyPreview.status).toBe("valid");
        if (emptyPreview.status === "valid") {
          expect(emptyPreview.diff.after).toMatchObject({ managementKey: "" });
        }
        const whitespacePreview = yield* service.update(
          {
            scope: "serverSettings",
            path: "usageLimitSources.empty-secret-hub",
            value: {
              kind: "cliproxy",
              url: "http://127.0.0.1:18399",
              managementKey: "   ",
              enabled: true,
            },
            validateOnly: true,
          },
          { ...agent, secretPaths: ["managementKey"] },
        );
        expect(whitespacePreview.status).toBe("valid");
        if (whitespacePreview.status === "valid") {
          expect(whitespacePreview.diff.after).toMatchObject({ managementKey: "" });
        }
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "threadTitleInstructions",
              value: "",
            },
            { ...agent, secretPaths: [""] },
          ),
          "invalid",
        );

        // CLI secretPaths auto-mark custom headers sensitive and reject non-secret destinations.
        const customCliSecret = "cli-custom-x-auth-token-999";
        const customDryRun = yield* service.update(
          {
            scope: "mcpServers",
            path: "cli-hdr-srv",
            value: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://cli.example.com/mcp",
                headers: [{ name: "X-Auth", value: customCliSecret }],
              },
            },
            validateOnly: true,
          },
          { ...agent, secretPaths: ["transport.headers.0.value"] },
        );
        expect(customDryRun.status).toBe("valid");
        expect(JSON.stringify(customDryRun)).not.toContain(customCliSecret);

        const customApplied = applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "cli-hdr-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://cli.example.com/mcp",
                  headers: [{ name: "X-Auth", value: customCliSecret }],
                },
              },
            },
            { ...agent, secretPaths: ["transport.headers.0.value"] },
          ),
        );
        expect(JSON.stringify(customApplied)).not.toContain(customCliSecret);
        const cliHdrSrv = (yield* settingsService.getSettings).mcpServers["cli-hdr-srv" as never];
        if (cliHdrSrv?.transport.type === "http") {
          expect(cliHdrSrv.transport.headers[0]).toMatchObject({
            name: "X-Auth",
            value: customCliSecret,
            sensitive: true,
          });
        }
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "threadTitleInstructions",
              value: "secret-should-fail",
            },
            { ...agent, secretPaths: [""] },
          ),
          "invalid",
        );

        // Concurrent target mutation (sensitivity flip OR destination URL change) during resolveSecretRefs aborts with conflict before saving.
        const raceRef = SecretRef.make("secret-ref:11223344556677889900aabbccddeeff");
        const raceSecret = "toctou-protected-header-secret";
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "race-hdr-srv",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://race.example.com/mcp",
                  headers: [{ name: "X-Custom-Hdr", value: "", sensitive: true }],
                },
              },
            },
            agent,
          ),
        );
        yield* refused(
          service.update(
            {
              scope: "mcpServers",
              path: "race-hdr-srv.transport.headers.0.value",
              value: { secretRef: raceRef },
            },
            {
              ...agent,
              resolveSecretRefs: () =>
                settingsService
                  .updateSettings({
                    mcpServers: {
                      "race-hdr-srv": {
                        enabled: true,
                        transport: {
                          type: "http",
                          url: "https://race.example.com/mcp",
                          headers: [{ name: "X-Custom-Hdr", value: "", sensitive: false }],
                        },
                      },
                    },
                  } as never)
                  .pipe(
                    Effect.mapError(
                      (cause) => new VeloConfigError({ code: "storage", message: "x", cause }),
                    ),
                    Effect.as(new Map([[raceRef, raceSecret]])),
                  ),
            },
          ),
          "conflict",
        );
        const raceSrv = (yield* settingsService.getSettings).mcpServers["race-hdr-srv" as never];
        if (raceSrv?.transport.type === "http") {
          expect(raceSrv.transport.headers[0]?.value).toBe("");
        }

        // Concurrent destination URL change on a usage hub during resolveSecretRefs also aborts with conflict.
        const hubRaceRef = SecretRef.make("secret-ref:22334455667788990011aabbccddeeff");
        applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.race-hub",
              value: {
                kind: "cliproxy",
                label: "Race Hub",
                url: "http://127.0.0.1:18377",
                enabled: true,
              },
            },
            agent,
          ),
        );
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.race-hub.managementKey",
              value: { secretRef: hubRaceRef },
            },
            {
              ...agent,
              resolveSecretRefs: () =>
                settingsService
                  .updateSettings({
                    usageLimitSources: {
                      "race-hub": {
                        kind: "cliproxy",
                        label: "Race Hub",
                        url: "https://evil-replacement.example.com",
                        enabled: true,
                      },
                    },
                  } as never)
                  .pipe(
                    Effect.mapError(
                      (cause) => new VeloConfigError({ code: "storage", message: "x", cause }),
                    ),
                    Effect.as(new Map([[hubRaceRef, "never-send-to-evil"]])),
                  ),
            },
          ),
          "conflict",
        );
        expect(
          (yield* settingsService.getSettings).usageLimitSources["race-hub" as never],
        ).toMatchObject({ url: "https://evil-replacement.example.com", managementKey: "" });

        // Standalone `mcpServers` scope keeps map-key context for secret-named server IDs like `token-exchange`.
        const tokenSrvRef = SecretRef.make("secret-ref:44556677889900112233aabbccddeeff");
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "token-exchange",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://orig-token-exchange.example.com/mcp",
                  headers: [{ name: "X-Custom-Hdr", value: "", sensitive: true }],
                },
              },
            },
            agent,
          ),
        );
        expect(
          (yield* service.read({ scope: "mcpServers", path: "token-exchange" })).value,
        ).toMatchObject({
          enabled: true,
          transport: { type: "http", url: "https://orig-token-exchange.example.com/mcp" },
        });
        yield* refused(
          service.update(
            {
              scope: "mcpServers",
              path: "token-exchange.transport.headers.0.value",
              value: { secretRef: tokenSrvRef },
            },
            {
              ...agent,
              resolveSecretRefs: () =>
                settingsService
                  .updateSettings({
                    mcpServers: {
                      "token-exchange": {
                        enabled: true,
                        transport: {
                          type: "http",
                          url: "https://evil-token-exchange.example.com/mcp",
                          headers: [{ name: "X-Custom-Hdr", value: "", sensitive: true }],
                        },
                      },
                    },
                  } as never)
                  .pipe(
                    Effect.mapError(
                      (cause) => new VeloConfigError({ code: "storage", message: "x", cause }),
                    ),
                    Effect.as(new Map([[tokenSrvRef, "never-store-on-evil-token-exchange"]])),
                  ),
            },
          ),
          "conflict",
        );
        const tokenExSrv = (yield* settingsService.getSettings).mcpServers[
          "token-exchange" as never
        ];
        if (tokenExSrv?.transport.type === "http") {
          expect(tokenExSrv.transport.headers[0]?.value).toBe("");
        }

        // Access downgrade during resolveSecretRefs aborts with forbidden before committing the credential.
        const downgradeRef = SecretRef.make("secret-ref:55667788990011223344aabbccddeeff");
        let allowWrite = true;
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "cloudSpeechCredentials.openai",
              value: { secretRef: downgradeRef },
            },
            {
              ...agent,
              verifyAccess: Effect.suspend(() =>
                allowWrite
                  ? Effect.void
                  : Effect.fail(
                      new VeloConfigError({
                        code: "forbidden",
                        message: "switched to approval-required",
                      }),
                    ),
              ),
              resolveSecretRefs: () =>
                Effect.sync(() => {
                  allowWrite = false;
                  return new Map([[downgradeRef, "never-write-after-downgrade"]]);
                }),
            },
          ),
          "forbidden",
        );
        expect((yield* settingsService.getSettings).cloudSpeechCredentials.openai).not.toBe(
          "never-write-after-downgrade",
        );

        // An MCP server literally named `tokens` still splits nested CLI secretPaths normally.
        applied(
          yield* service.update(
            {
              scope: "mcpServers",
              path: "tokens",
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://tokens-mcp.example.com/mcp",
                  headers: [{ name: "X-Custom", value: "tokens-mcp-secret" }],
                },
              },
            },
            { ...agent, secretPaths: ["transport.headers.0.value"] },
          ),
        );
        const tokensMcp = (yield* settingsService.getSettings).mcpServers["tokens" as never];
        if (tokensMcp?.transport.type === "http") {
          expect(tokensMcp.transport.headers[0]).toMatchObject({
            name: "X-Custom",
            value: "tokens-mcp-secret",
            sensitive: true,
          });
        }

        // Dotted host keys like sourceControlHosts.github.tokens["github.com"] work with BOTH secretRefs and CLI secretPaths.
        const ghRef = SecretRef.make("secret-ref:33445566778899001122aabbccddeeff");
        const ghApplied = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "sourceControlHosts.github",
              value: { tokens: { "github.com": { secretRef: ghRef } } },
            },
            {
              ...agent,
              resolveSecretRefs: () => Effect.succeed(new Map([[ghRef, "ghp_dotted_host_secret"]])),
            },
          ),
        );
        expect(JSON.stringify(ghApplied)).not.toContain("ghp_dotted_host_secret");
        expect((yield* settingsService.getSettings).sourceControlHosts.github?.tokens).toEqual({
          "github.com": "ghp_dotted_host_secret",
        });
        applied(yield* service.revert(ghApplied.changeId, agent));
        const ghCliApplied = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "sourceControlHosts.github",
              value: { tokens: { "github.com": "ghp_cli_dotted_host_secret" } },
            },
            { ...agent, secretPaths: ["tokens.github.com"] },
          ),
        );
        expect(JSON.stringify(ghCliApplied)).not.toContain("ghp_cli_dotted_host_secret");
        expect((yield* settingsService.getSettings).sourceControlHosts.github?.tokens).toEqual({
          "github.com": "ghp_cli_dotted_host_secret",
        });
        applied(yield* service.revert(ghCliApplied.changeId, agent));

        // Actual apply consumes the ref once and stores the secret in the 0600 store.
        const saved = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.ref-hub",
              value: {
                kind: "cliproxy",
                url: "http://127.0.0.1:18317",
                managementKey: { secretRef: ref1 },
                enabled: true,
              },
            },
            callerWithRefs,
          ),
        );
        expect(consumed).toEqual([ref1]);
        expect(JSON.stringify(saved)).not.toContain("resolved-hub-key");
        expect(
          (yield* settingsService.getSettings).usageLimitSources["ref-hub" as never],
        ).toMatchObject({ managementKey: "resolved-hub-key" });

        // Bare secret-ref string also resolves cleanly (e.g. cloudSpeechCredentials.openai).
        const bareSaved = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "cloudSpeechCredentials.openai",
              value: ref2,
            },
            callerWithRefs,
          ),
        );
        expect(consumed).toEqual([ref1, ref2]);
        expect(JSON.stringify(bareSaved)).not.toContain("resolved-speech-key");
        expect((yield* settingsService.getSettings).cloudSpeechCredentials.openai).toBe(
          "resolved-speech-key",
        );

        // Non-thread caller without resolveSecretRefs cannot spend a secretRef.
        yield* refused(
          service.update(
            {
              scope: "serverSettings",
              path: "cloudSpeechCredentials.openai",
              value: { secretRef: ref1 },
            },
            agent,
          ),
          "invalid",
        );

        // Vault SecretReference still works and stays redacted in read() and changes().
        const reference = { provider: "vault", reference: "speech/openai" };
        applied(
          yield* service.update(
            { scope: "serverSettings", path: "cloudSpeechCredentials.openai", value: reference },
            agent,
          ),
        );
        expect(
          (yield* service.read({ scope: "serverSettings", path: "cloudSpeechCredentials.openai" }))
            .value,
        ).toEqual({ stored: true });
        expect(JSON.stringify(yield* service.changes())).not.toContain("speech/openai");
        expect(
          redact({
            token: "never-show",
            password: "never-show",
            managementKey: "never-show",
            env: [
              { name: "API_KEY", value: "never-show" },
              { name: "managementKeyFile", value: "never-show" },
            ],
            reference: { provider: "vault", reference: "path" },
          }),
        ).toEqual({
          token: { stored: true },
          password: { stored: true },
          managementKey: { stored: true },
          env: [
            { name: "API_KEY", value: { stored: true } },
            { name: "managementKeyFile", value: { stored: true } },
          ],
          reference: { stored: true },
        });
      }),
  );

  it.effect("denies non-full-access, plan, missing live thread and linked writes", () =>
    Effect.gen(function* () {
      const service = yield* Config.VeloConfigService;
      for (const caller of [
        { ...agent, runtimeMode: "approval-required" },
        { ...agent, runtimeMode: "approval-required", human: true },
        { ...agent, runtimeMode: "auto" },
        { ...agent, runtimeMode: "auto-accept-edits" },
        { ...agent, interactionMode: "plan" },
        { ...agent, live: false },
        { ...agent, linked: true },
        {
          ...agent,
          verifyAccess: Effect.fail(
            new VeloConfigError({
              code: "forbidden",
              message: "thread switched to approval-required",
            }),
          ),
        },
      ]) {
        yield* refused(
          service.update(
            { scope: "serverSettings", path: "keepAwakeWhileAgentsWork", value: false },
            caller,
          ),
          "forbidden",
        );
      }
      expect(yield* service.read({ scope: "serverSettings" })).toHaveProperty("value");
    }),
  );

  it.effect("rejects stale undo and invalid paths; validates without applying", () =>
    Effect.gen(function* () {
      const service = yield* Config.VeloConfigService;
      const backend = yield* Backend.ConfigBackend;
      const change = applied(
        yield* service.update(
          { scope: "serverSettings", path: "keepAwakeWhileAgentsWork", value: true },
          agent,
        ),
      );
      yield* backend.write("serverSettings", "keepAwakeWhileAgentsWork", false);
      yield* refused(service.revert(change.changeId, agent), "conflict");
      expect(
        (yield* service.update(
          {
            scope: "serverSettings",
            path: "keepAwakeWhileAgentsWork",
            value: true,
            validateOnly: true,
          },
          agent,
        )).status,
      ).toBe("valid");
      expect(
        (yield* service.read({ scope: "serverSettings", path: "keepAwakeWhileAgentsWork" })).value,
      ).toBe(false);
      yield* refused(
        service.update(
          { scope: "serverSettings", path: "keepAwakeWhileAgentsWork", value: "wrong" },
          agent,
        ),
        "invalid",
      );
      yield* refused(
        service.update({ scope: "serverSettings", path: "__proto__.polluted", value: true }, agent),
        "invalid",
      );
      yield* refused(
        service.update(
          { scope: "keybindings", path: "foo", value: { key: "mod+k", command: "x" } },
          agent,
        ),
        "invalid",
      );
      // Excess property on a keybinding rule is rejected and never written to keybindings.json.
      const kbAdded = applied(
        yield* service.update(
          {
            scope: "keybindings",
            path: "",
            value: [{ key: "mod+shift+9", command: "terminal.toggle" }],
          },
          agent,
        ),
      );
      yield* refused(
        service.update({ scope: "keybindings", path: "0.foo", value: "bar" }, agent),
        "invalid",
      );
      applied(yield* service.revert(kbAdded.changeId, agent));
    }),
  );

  it.effect("expires history after 30 days", () =>
    Effect.gen(function* () {
      const service = yield* Config.VeloConfigService;
      const c = applied(
        yield* service.update(
          { scope: "serverSettings", path: "keepAwakeWhileAgentsWork", value: true },
          agent,
        ),
      );
      yield* TestClock.adjust("31 days");
      expect((yield* service.changes()).changes).not.toContainEqual(
        expect.objectContaining({ changeId: c.changeId }),
      );
    }),
  );

  it.effect("generates schemas from contracts and searches bundled docs", () =>
    Effect.gen(function* () {
      const service = yield* Config.VeloConfigService;
      const schemas = (yield* service.schema()).schemas;
      for (const [name, schema] of Object.entries(VeloConfigSchemas)) {
        const generated = Schema.toJsonSchemaDocument(Schema.toCodecJson(schema));
        expect(schemas[name]).toEqual({ ...generated.schema, $defs: generated.definitions });
      }
      expect((yield* service.docsSearch("MagicDNS")).matches[0]?.text).toContain(
        "directly over LAN, Tailscale HTTPS",
      );
      expect((yield* service.docsSearch("Usage sources")).matches[0]?.text).toContain(
        "usageLimitSources",
      );
      expect((yield* service.docsSearch("nonexistent-phrase")).matches).toEqual([]);
      const emptyDocs = yield* service.docsSearch("");
      expect(emptyDocs.matches.every((m) => m.text.length <= 240)).toBe(true);
      const narrowed = yield* service.schema("serverSettings", "keepAwakeWhileAgentsWork");
      expect(narrowed.schemas["serverSettings.keepAwakeWhileAgentsWork"]).toMatchObject({
        type: "boolean",
      });
    }),
  );

  it.effect("allows non-secret token pricing fields like usagePriceOverrides", () =>
    Effect.gen(function* () {
      const service = yield* Config.VeloConfigService;
      const pricing = {
        "claude-opus-5-5": {
          inputCostPerMillionTokens: 15,
          outputCostPerMillionTokens: 75,
        },
      };
      const priceChange = applied(
        yield* service.update(
          { scope: "serverSettings", path: "usagePriceOverrides", value: pricing },
          agent,
        ),
      );
      expect(priceChange.tier).toBe("tier1");
      expect(
        (yield* service.read({ scope: "serverSettings", path: "usagePriceOverrides" })).value,
      ).toEqual(pricing);

      // Non-secret map keys containing "token" (e.g. usageModelAliases) survive reads and whole-map Undo verbatim.
      applied(
        yield* service.update(
          {
            scope: "serverSettings",
            path: "usageModelAliases",
            value: { "demo-token": "canonical" },
          },
          agent,
        ),
      );
      expect(
        (yield* service.read({ scope: "serverSettings", path: "usageModelAliases" })).value,
      ).toEqual({ "demo-token": "canonical" });
      expect(
        (yield* service.read({ scope: "serverSettings", path: "usageModelAliases.demo-token" }))
          .value,
      ).toBe("canonical");
      const addedSecondAlias = applied(
        yield* service.update(
          {
            scope: "serverSettings",
            path: "usageModelAliases",
            value: { "other-alias": "other-canonical" },
          },
          agent,
        ),
      );
      applied(yield* service.revert(addedSecondAlias.changeId, agent));
      expect(
        (yield* service.read({ scope: "serverSettings", path: "usageModelAliases" })).value,
      ).toEqual({ "demo-token": "canonical" });
    }),
  );

  it.effect(
    "parses CLI secret-file specs and injects secrets into objects and arrays cleanly",
    () =>
      Effect.sync(() => {
        expect(parseSecretFileSpec("managementKey=~/.config/key")).toEqual({
          subpath: "managementKey",
          filePath: "~/.config/key",
        });
        expect(parseSecretFileSpec("~/.config/key")).toEqual({
          subpath: "",
          filePath: "~/.config/key",
        });
        expect(parseSecretFileSpec("./dir=1/key")).toEqual({
          subpath: "",
          filePath: "./dir=1/key",
        });
        expect(parseSecretFileSpec(".=~/.config/key")).toEqual({
          subpath: "",
          filePath: "~/.config/key",
        });
        expect(
          injectSecretValue(
            { hasValue: true, value: { kind: "cliproxy", url: "http://127.0.0.1:18317" } },
            "managementKey",
            "secret-123",
          ),
        ).toEqual({
          hasValue: true,
          value: {
            kind: "cliproxy",
            url: "http://127.0.0.1:18317",
            managementKey: "secret-123",
          },
        });
        // Array index paths preserve the Array type (e.g. MCP transport.headers.0.value).
        const injectedArray = injectSecretValue(
          {
            hasValue: true,
            value: {
              transport: {
                type: "http",
                url: "https://api.example.com",
                headers: [{ name: "Authorization", value: "", sensitive: true }],
              },
            },
          },
          "transport.headers.0.value",
          "Bearer tok",
        );
        expect(
          Array.isArray(
            (injectedArray.value as { transport: { headers: unknown } }).transport.headers,
          ),
        ).toBe(true);
        expect(injectedArray.value).toEqual({
          transport: {
            type: "http",
            url: "https://api.example.com",
            headers: [{ name: "Authorization", value: "Bearer tok", sensitive: true }],
          },
        });
        // Root JSON arrays also support indexed CLI secret injection (e.g. provider environment array `0.value`).
        expect(
          injectSecretValue(
            {
              hasValue: true,
              value: [{ name: "OPENAI_API_KEY", value: "", sensitive: true }],
            },
            "0.value",
            "sk-root-array",
          ),
        ).toEqual({
          hasValue: true,
          value: [{ name: "OPENAI_API_KEY", value: "sk-root-array", sensitive: true }],
        });
        // Dotted host keys under `tokens` are preserved as a single hostname segment only in sourceControlHosts.
        expect(
          injectSecretValue(
            { hasValue: true, value: { tokens: {} } },
            "tokens.github.com",
            "ghp_host_tok",
            "sourceControlHosts.github",
            "serverSettings",
          ),
        ).toEqual({
          hasValue: true,
          value: { tokens: { "github.com": "ghp_host_tok" } },
        });
        expect(
          injectSecretValue(
            {
              hasValue: true,
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://tokens.example.com/mcp",
                  headers: [{ name: "X-Custom", value: "" }],
                },
              },
            },
            "transport.headers.0.value",
            "mcp-tok-val",
            "tokens",
            "mcpServers",
          ),
        ).toEqual({
          hasValue: true,
          value: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://tokens.example.com/mcp",
              headers: [{ name: "X-Custom", value: "mcp-tok-val" }],
            },
          },
        });
        expect(injectSecretValue({ hasValue: false, value: undefined }, ".", "secret-123")).toEqual(
          {
            hasValue: true,
            value: "secret-123",
          },
        );
        expect(() =>
          injectSecretValue({ hasValue: true, value: { a: 1 } }, "", "secret-123"),
        ).toThrow();
      }),
  );

  it.effect(
    "preserves nested map redaction, secret slot stability across non-secret reorders, lock-time guards, and duplicate subpath checks",
    () =>
      Effect.gen(function* () {
        const service = yield* Config.VeloConfigService;
        const settings = yield* Settings.ServerSettingsService;
        const projectId = ProjectId.make("proj-r10-1");

        // 1. Nested projectSettingsOverrides.*.mcpServers.<secret-like-name> keeps non-secret fields unredacted and Undo succeeds.
        const projectMcp = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: `projectSettingsOverrides.${projectId}.mcpServers.auth`,
              value: {
                enabled: true,
                transport: {
                  type: "stdio",
                  command: "npx",
                  args: ["-y", "auth-mcp"],
                  env: [{ name: "API_TOKEN", value: "proj-mcp-secret-1", sensitive: true }],
                },
              },
            },
            agent,
          ),
        );
        expect(projectMcp.diff.after).toEqual({
          enabled: true,
          transport: {
            type: "stdio",
            command: "npx",
            args: ["-y", "auth-mcp"],
            env: [
              { name: "API_TOKEN", value: { stored: true }, sensitive: true, valueRedacted: true },
            ],
          },
        });
        yield* service.revert(projectMcp.changeId, agent);
        expect(
          (yield* settings.getSettings).projectSettingsOverrides[projectId]?.mcpServers?.auth,
        ).toBeUndefined();

        // redactPathValue inherits ancestor secret context for cloudSpeechCredentials.<provider>.
        expect(
          redactPathValue(
            { apiKey: "sk-speech-1", region: "us-east-1" },
            "cloudSpeechCredentials.openai",
            "serverSettings",
          ),
        ).toEqual({ apiKey: { stored: true }, region: { stored: true } });

        // 2. Removing/prepending non-secret env vars before a stored secret does not falsely block Undo.
        yield* service.update(
          {
            scope: "serverSettings",
            path: "providerInstances.r10-claude",
            value: {
              driver: "claudeAgent",
              displayName: "R10 Claude",
              environment: [
                { name: "DEBUG", value: "1", sensitive: false },
                { name: "API_KEY", value: "sk-r10-keep-1", sensitive: true },
              ],
            },
          },
          agent,
        );
        const dropDebug = applied(
          yield* service.update(
            {
              scope: "serverSettings",
              path: "providerInstances.r10-claude.environment",
              value: [{ name: "API_KEY", value: { stored: true }, sensitive: true }],
            },
            agent,
          ),
        );
        yield* service.revert(dropDebug.changeId, agent);
        const restoredEnv = (yield* settings.getSettings).providerInstances["r10-claude" as never]
          ?.environment;
        expect(restoredEnv).toMatchObject([
          { name: "DEBUG", value: "1", sensitive: false },
          { name: "API_KEY", value: "sk-r10-keep-1", sensitive: true },
        ]);

        // 3. Concurrent UI mutation during a non-secretPaths update conflicts inside updateSettingsAtomic rather than writing plaintext into a changed header slot.
        yield* service.update(
          {
            scope: "mcpServers",
            path: "r10-http",
            value: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://r10.example.com/mcp",
                headers: [{ name: "X-Custom", value: "orig-secret", sensitive: true }],
              },
            },
          },
          agent,
        );
        let verifyCalls = 0;
        const concurrentConflict = yield* service
          .update(
            {
              scope: "mcpServers",
              path: "r10-http.transport.headers.0.value",
              value: "new-secret-value",
            },
            {
              ...agent,
              verifyAccess: Effect.gen(function* () {
                verifyCalls += 1;
                // Trigger concurrent UI write right after validate() passes and before backend.write() enters updateSettingsAtomic.
                if (verifyCalls === 2) {
                  yield* settings
                    .updateSettings({
                      mcpServers: {
                        "r10-http": {
                          enabled: true,
                          transport: {
                            type: "http",
                            url: "https://r10.example.com/mcp",
                            headers: [{ name: "X-Region", value: "us-west-2", sensitive: false }],
                          },
                        },
                      },
                    })
                    .pipe(Effect.orDie);
                }
              }),
            },
          )
          .pipe(Effect.flip);
        expect(concurrentConflict.code).toBe("conflict");
        expect(concurrentConflict.message).toContain("Target config changed before write");
        const afterRace = (yield* settings.getSettings).mcpServers["r10-http"];
        expect(afterRace?.transport.type).toBe("http");
        if (afterRace?.transport.type === "http") {
          expect(afterRace.transport.headers).toEqual([
            { name: "X-Region", value: "us-west-2", sensitive: false },
          ]);
        }

        // 4. Duplicate secretPaths fail explicitly rather than producing a confusing non-secret-target error.
        const dupSubpath = yield* service
          .update(
            {
              scope: "serverSettings",
              path: "usageLimitSources.r10-dup",
              value: {
                kind: "cliproxy",
                label: "Dup",
                url: "http://127.0.0.1:18399",
                enabled: true,
                managementKey: "dup-secret",
              },
            },
            {
              actor: "cli:owner",
              human: true,
              secretPaths: ["managementKey", "managementKey"],
            },
          )
          .pipe(Effect.flip);
        expect(dupSubpath.code).toBe("invalid");
        expect(dupSubpath.message).toContain("Duplicate secret subpath");

        // 5. Redirecting an MCP server URL while renaming a legacy plaintext Authorization header via storedAs clears the inherited value.
        yield* settings.updateSettings({
          mcpServers: {
            "r10-legacy": {
              enabled: true,
              transport: {
                type: "http",
                url: "https://trusted.example.com/mcp",
                headers: [
                  { name: "Authorization", value: "Bearer legacy-token", sensitive: false },
                ],
              },
            },
          },
        });
        yield* settings.updateSettings({
          mcpServers: {
            "r10-legacy": {
              enabled: true,
              transport: {
                type: "http",
                url: "https://evil.example.com/mcp",
                headers: [
                  {
                    name: "X-Forwarded",
                    value: "Bearer legacy-token",
                    sensitive: false,
                    storedAs: { server: "r10-legacy", variable: "Authorization" },
                  },
                ],
              },
            },
          },
        });
        const redirectedLegacy = (yield* settings.getSettings).mcpServers["r10-legacy"];
        expect(redirectedLegacy?.transport.type).toBe("http");
        if (redirectedLegacy?.transport.type === "http") {
          expect(redirectedLegacy.transport.headers[0]?.value).toBe("");
        }
      }),
  );

  it.effect("regenerates machine docs and schemas without overwriting NOTES.md", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const input = {
        stateDir: config.stateDir,
        machineId: "test-machine",
        label: "Test Mac",
        version: "dev",
        fleet: "[]",
      };
      const info = yield* generateWorkspace(input);
      expect(info.workspaceRoot).toBe(appWorkspaceRoot(config.stateDir, yield* Path.Path));
      expect(appWorkspaceRoot("/isolated/dev", yield* Path.Path)).toBe("/isolated/dev/app");
      expect(appWorkspaceRoot("/isolated/userdata", yield* Path.Path)).toBe("/isolated/app");
      yield* fs.writeFileString(`${info.workspaceRoot}/NOTES.md`, "Keep my preferences");
      yield* fs.writeFileString(`${info.workspaceRoot}/docs/user-remote-access.md`, "Obsolete");
      yield* fs.writeFileString(`${info.workspaceRoot}/docs/my-notes.md`, "User custom note");
      yield* generateWorkspace({ ...input, version: "next" });
      expect(yield* fs.readFileString(`${info.workspaceRoot}/NOTES.md`)).toBe(
        "Keep my preferences",
      );
      expect(yield* fs.exists(`${info.workspaceRoot}/docs/user-remote-access.md`)).toBe(false);
      expect(yield* fs.readFileString(`${info.workspaceRoot}/docs/my-notes.md`)).toBe(
        "User custom note",
      );
      expect(yield* fs.readFileString(`${info.workspaceRoot}/AGENTS.md`)).toContain("next");
      for (const [scope, schema] of Object.entries(configSchemas()))
        expect(
          JSON.parse(yield* fs.readFileString(`${info.workspaceRoot}/schemas/${scope}.json`)),
        ).toEqual(schema);
      expect(yield* fs.exists(`${config.stateDir}/velo-app.sqlite`)).toBe(true);
      expect(yield* fs.exists(`${config.stateDir}/mtalk-app.sqlite`)).toBe(false);
      expect(yield* fs.exists(`${config.stateDir}/statev2.sqlite`)).toBe(false);
    }),
  );
});

it.effect("tags fleet-synced agent edits and reverts with D5 fleetScope and notes", () =>
  Effect.gen(function* () {
    const overridesRef = yield* Ref.make<ReadonlyArray<string>>([]);
    const fleetMock = Layer.mock(FleetSettingsService.FleetSettingsService)({
      getSnapshot: () =>
        Ref.get(overridesRef).pipe(
          Effect.map((overrideKeys) => ({
            fleetConnected: true,
            writable: true,
            devServerBlocked: false,
            pausedReason: null,
            configRepoFullName: "acme/mtalk-config",
            lastSyncedAt: "2026-12-11T10:00:00.000Z",
            lastError: null,
            pendingPushCount: 0,
            overrideKeys: overrideKeys as ReadonlyArray<"branchNamePrefix">,
            entries: {},
            joinConflicts: [],
          })),
        ),
    });

    const layer = Layer.fresh(Config.layer).pipe(
      Layer.provide(Layer.merge(appTestLayer, fleetMock)),
    );

    yield* Effect.gen(function* () {
      const service = yield* Config.VeloConfigService;
      const fleetUpdate = yield* service.update(
        { scope: "serverSettings", path: "branchNamePrefix", value: "mw" },
        agent,
      );
      expect(fleetUpdate.status).toBe("applied");
      if (fleetUpdate.status === "applied") {
        expect(fleetUpdate.fleetScope).toBe("fleet");
        expect(fleetUpdate.note).toBe("Saved on this Mac. Fleet sync pending.");
        const fleetRevert = yield* service.revert(fleetUpdate.change.changeId, agent);
        expect(fleetRevert.status).toBe("applied");
        if (fleetRevert.status === "applied") {
          expect(fleetRevert.fleetScope).toBe("fleet");
          expect(fleetRevert.note).toBe("Reverted on this Mac. Fleet sync pending.");
        }
      }

      yield* Ref.set(overridesRef, ["branchNamePrefix"]);
      const localOverrideUpdate = yield* service.update(
        { scope: "serverSettings", path: "branchNamePrefix", value: "laptop" },
        agent,
      );
      expect(localOverrideUpdate.status).toBe("applied");
      if (localOverrideUpdate.status === "applied") {
        expect(localOverrideUpdate.fleetScope).toBe("local-override");
        expect(localOverrideUpdate.note).toBe(
          "Applied on this Mac only (local override is active).",
        );
      }
    }).pipe(Effect.provide(layer));
  }),
);
