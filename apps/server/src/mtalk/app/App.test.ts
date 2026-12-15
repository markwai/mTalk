import { appTestLayer, persistentAppTestLayer } from "./App.testkit.ts";
import { expect, it } from "@effect/vitest";
import {
  MtalkConfigSchemas,
  MtalkConfigError,
  ServerSettingsPatch,
  type MtalkConfigUpdateResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../../config.ts";
import * as FleetSettingsService from "../fleetSettings/FleetSettingsService.ts";
import * as Backend from "./ConfigBackend.ts";
import * as Config from "./MtalkConfigService.ts";
import { generateWorkspace, configSchemas, appWorkspaceRoot } from "./workspace.ts";
import { classify, redact } from "./safety.ts";

const owner = { actor: "test:owner", human: true };
const agent = { actor: "test:thread", live: true, runtimeMode: "auto", interactionMode: "default" };
const applied = (result: MtalkConfigUpdateResult) => {
  expect(result.status).toBe("applied");
  if (result.status !== "applied") throw new Error("Expected applied");
  return result.change;
};
const pending = (result: MtalkConfigUpdateResult) => {
  expect(result.status).toBe("pending");
  if (result.status !== "pending") throw new Error("Expected pending");
  return result.pending;
};
const refused = <A, R>(
  effect: Effect.Effect<A, MtalkConfigError, R>,
  code: MtalkConfigError["code"],
) =>
  effect.pipe(
    Effect.flip,
    Effect.map((e) => expect(e.code).toBe(code)),
  );

it.layer(appTestLayer)("Your mTalk App", (it) => {
  it.effect("classifies every writable setting and refuses unknown settings by default", () =>
    Effect.sync(() => {
      const manual = new Set([
        "requireConnectDeviceApproval",
        "enablePreviewTunnel",
        "observability",
        "mtalkUsageOwnAgySignIn",
        "mtalkHubRoutingPaused",
        "mtalkHubRoutingLocalPolicy",
        "secretProviders",
        "setModelFavorites",
        "setModelsHidden",
        "setProviderModelOrder",
        "migrateModelPreferences",
      ]);
      for (const key of Object.keys(ServerSettingsPatch.fields)) {
        const tier = classify("serverSettings", key, true);
        if (manual.has(key)) expect(tier, key).toBe("tier3");
        else expect(["tier1", "tier2"], key).toContain(tier);
      }
      expect(classify("serverSettings", "futureUnknownSetting", true)).toBe("tier3");
      for (const path of [
        "providerInstances.codex.config.binaryPath",
        "providerInstances.codex.config.args",
        "defaultProjectScripts",
        "projectSettingsOverrides",
        "workflowsEnabled",
        "workstreamModelSelection",
        "autoResumeLimitedThreads",
      ])
        expect(classify("serverSettings", path, true)).toBe("tier2");
    }),
  );
  it.effect("tier 1 applies and undo restores the actual setting", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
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
  it.effect("lets a local agent hide just the account card and undo it", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
      const scope = "serverSettings" as const;
      const path = "usageCard.showAccounts";
      const before = yield* service.read({ scope, path: "usageCard" });
      expect(before.value).toMatchObject({ showAccounts: true, showMachines: true });
      const change = applied(yield* service.update({ scope, path, value: false }, agent));
      expect((yield* service.read({ scope, path: "usageCard" })).value).toMatchObject({
        showAccounts: false,
        showMachines: true,
      });
      applied(yield* service.revert(change.changeId, agent));
      expect(yield* service.read({ scope, path: "usageCard" })).toEqual(before);
    }),
  );
  it.effect("lists the latest 50 changes unless asked for up to 200", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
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
  it.effect("tier 2 previews exact diff, requires human confirmation once, and can undo", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
      const before = yield* service.read({ scope: "serverSettings", path: "workflowsEnabled" });
      const p = pending(
        yield* service.update(
          { scope: "serverSettings", path: "workflowsEnabled", value: !before.value },
          agent,
        ),
      );
      expect(p.diff).toMatchObject({ before: before.value, after: !before.value });
      expect(yield* service.read({ scope: "serverSettings", path: "workflowsEnabled" })).toEqual(
        before,
      );
      yield* refused(service.confirm(p, agent), "forbidden");
      const change = applied(yield* service.confirm(p, owner));
      yield* refused(service.confirm(p, owner), "conflict");
      yield* refused(service.revert(change.changeId, agent), "forbidden");
      applied(yield* service.revert(change.changeId, owner));
      expect(yield* service.read({ scope: "serverSettings", path: "workflowsEnabled" })).toEqual(
        before,
      );
    }),
  );
  it.effect("MCP servers and script keybindings require confirmation and undo", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
      const value = {
        demo: { enabled: true, transport: { type: "stdio", command: "demo", args: [], env: [] } },
      };
      const p = pending(yield* service.update({ scope: "mcpServers", value }, agent));
      const change = applied(yield* service.confirm(p, owner));
      expect((yield* service.read({ scope: "mcpServers" })).value).toMatchObject(value);
      applied(yield* service.revert(change.changeId, owner));
      expect((yield* service.read({ scope: "mcpServers" })).value).toEqual({});
      const keyP = pending(
        yield* service.update(
          { scope: "keybindings", value: [{ key: "mod+j", command: "script.demo.run" }] },
          agent,
        ),
      );
      const keyChange = applied(yield* service.confirm(keyP, owner));
      applied(yield* service.revert(keyChange.changeId, owner));
      expect((yield* service.read({ scope: "keybindings" })).value).toEqual([]);
    }),
  );
  it.effect("fleet profile updates preview, confirm and undo on this machine", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
      const before = yield* service.read({ scope: "fleetProfile", path: "configRepoFullName" });
      const p = pending(
        yield* service.update(
          { scope: "fleetProfile", path: "configRepoFullName", value: "acme/mtalk-config" },
          agent,
        ),
      );
      const c = applied(yield* service.confirm(p, owner));
      expect(
        (yield* service.read({ scope: "fleetProfile", path: "configRepoFullName" })).value,
      ).toBe("acme/mtalk-config");
      applied(yield* service.revert(c.changeId, owner));
      expect(yield* service.read({ scope: "fleetProfile", path: "configRepoFullName" })).toEqual(
        before,
      );
      yield* service.validate();
    }),
  );
  it.effect("refuses all destructive and lock-out settings", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
      for (const [scope, path] of [
        ["serverSettings", "enablePreviewTunnel"],
        ["serverSettings", "auth"],
        ["serverSettings", "managedPolicy"],
        ["serverSettings", "sessions"],
        ["serverSettings", "pairings"],
        ["serverSettings", "projects"],
        ["serverSettings", "threads"],
        ["serverSettings", "uninstall"],
        ["fleetProfile", "signOut"],
        ["fleetProfile", "requireDeviceApproval"],
      ] as const) {
        yield* refused(service.update({ scope, path, value: false }, agent), "forbidden");
      }
    }),
  );
  it.effect("rejects plaintext secrets and redacts references and sensitive variables", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
      for (const input of [
        {
          scope: "serverSettings" as const,
          path: "cloudSpeechCredentials.openai",
          value: "pasted-secret",
        },
        {
          scope: "mcpServers" as const,
          value: {
            demo: {
              transport: {
                type: "stdio",
                command: "demo",
                env: [{ name: "TOKEN", sensitive: true, value: "pasted-secret" }],
              },
            },
          },
        },
      ])
        yield* refused(service.update(input, agent), "secret");
      expect(
        redact({
          token: "never-show",
          password: "never-show",
          env: [{ name: "API_KEY", value: "never-show" }],
          reference: { provider: "vault", reference: "path" },
        }),
      ).toEqual({
        token: { stored: true },
        password: { stored: true },
        env: [{ name: "API_KEY", value: { stored: true } }],
        reference: { stored: true },
      });
      const reference = { provider: "vault", reference: "speech/openai" };
      const p = pending(
        yield* service.update(
          { scope: "serverSettings", path: "cloudSpeechCredentials.openai", value: reference },
          agent,
        ),
      );
      applied(yield* service.confirm(p, owner));
      expect(
        (yield* service.read({ scope: "serverSettings", path: "cloudSpeechCredentials.openai" }))
          .value,
      ).toEqual({ stored: true });
      expect(JSON.stringify(yield* service.changes())).not.toContain("speech/openai");
    }),
  );
  it.effect("denies Supervised, plan, missing live thread and linked writes", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
      for (const caller of [
        { ...agent, runtimeMode: "approval-required" },
        { ...agent, runtimeMode: "approval-required", human: true },
        { ...agent, interactionMode: "plan" },
        { ...agent, live: false },
        { ...agent, linked: true },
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
  it.effect("rejects stale confirmation and undo; validates without applying", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
      const backend = yield* Backend.ConfigBackend;
      const before = yield* service.read({ scope: "serverSettings", path: "workflowsEnabled" });
      const p = pending(
        yield* service.update(
          { scope: "serverSettings", path: "workflowsEnabled", value: !before.value },
          agent,
        ),
      );
      yield* backend.write("serverSettings", "workflowsEnabled", !before.value);
      yield* refused(service.confirm(p, owner), "conflict");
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
    }),
  );
  it.effect(
    "file-backed usage edits need file access at preview and approval and refuse stale files",
    () =>
      Effect.gen(function* () {
        const service = yield* Config.MtalkConfigService;
        const fs = yield* FileSystem.FileSystem;
        const name = (yield* ServerConfig.ServerConfig).stateDir + "/sample-token";
        yield* fs.writeFileString(name, "sample-file-value", { mode: 0o600 });
        const path = "usageLimitSources.http-127.0.0.1-8123";
        const scope = "serverSettings" as const;
        const draft = {
          scope,
          path,
          value: { kind: "http", url: "http://127.0.0.1:8123", managementKeyFile: name },
        };
        const trusted = { ...owner, canReadFiles: true };
        yield* refused(service.update(draft, owner), "secret");
        const preview = pending(yield* service.update(draft, trusted));
        yield* refused(service.confirm(preview, owner), "secret");
        yield* fs.chmod(name, 0o644);
        yield* refused(service.confirm(preview, trusted), "secret");
        yield* fs.chmod(name, 0o600);
        const change = applied(yield* service.confirm(preview, trusted));
        yield* refused(service.confirm(preview, trusted), "conflict");
        expect((yield* service.read({ scope, path: path + ".managementKeyFile" })).value).toBe(
          name,
        );
        expect(
          JSON.stringify([yield* service.changes(), yield* service.read({ scope, path })]),
        ).not.toContain("sample-file-value");
        yield* service.revert(change.changeId, trusted);
        expect((yield* service.read({ scope, path })).value).toBeNull();
        expect(
          JSON.stringify(yield* service.schema(scope, "usageLimitSources.*.managementKey")),
        ).toContain("secretRef");
      }),
  );
  it.effect("expires confirmations after 15 minutes and history after 30 days", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
      const p = pending(
        yield* service.update(
          { scope: "serverSettings", path: "workflowsEnabled", value: true },
          agent,
        ),
      );
      const c = applied(
        yield* service.update(
          { scope: "serverSettings", path: "keepAwakeWhileAgentsWork", value: true },
          agent,
        ),
      );
      yield* TestClock.adjust("15 minutes");
      yield* refused(service.confirm(p, owner), "conflict");
      yield* TestClock.adjust("31 days");
      expect((yield* service.changes()).changes).not.toContainEqual(
        expect.objectContaining({ changeId: c.changeId }),
      );
    }),
  );
  it.effect("generates schemas from contracts and searches bundled docs", () =>
    Effect.gen(function* () {
      const service = yield* Config.MtalkConfigService;
      const schemas = (yield* service.schema()).schemas;
      for (const [name, schema] of Object.entries(MtalkConfigSchemas)) {
        const generated = Schema.toJsonSchemaDocument(Schema.toCodecJson(schema));
        expect(schemas[name]).toEqual({ ...generated.schema, $defs: generated.definitions });
      }
      expect((yield* service.docsSearch("MagicDNS")).matches[0]?.text).toContain(
        "directly over LAN, Tailscale HTTPS",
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
  it.effect(
    "allows non-secret token pricing fields like usagePriceOverrides and strips pending token from non-human callers",
    () =>
      Effect.gen(function* () {
        const service = yield* Config.MtalkConfigService;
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
        // Agent-staged pending change strips confirmationToken; human WS listing includes it.
        const staged = pending(
          yield* service.update(
            { scope: "serverSettings", path: "workflowsEnabled", value: true },
            agent,
          ),
        );
        expect(staged.confirmationToken).toBeUndefined();
        expect((yield* service.changes()).pending[0]?.confirmationToken).toBeUndefined();
        const humanToken = (yield* service.changes({ includeTokens: true })).pending[0]
          ?.confirmationToken;
        expect(typeof humanToken).toBe("string");
        expect(humanToken?.length).toBeGreaterThan(10);
        // Confirm by pendingId works for human caller after in-app approval prompt.
        const confirmed = applied(yield* service.confirm({ pendingId: staged.pendingId }, owner));
        expect(confirmed.tier).toBe("tier2");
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
      expect(yield* fs.exists(`${config.stateDir}/mtalk-app.sqlite`)).toBe(true);
      expect(yield* fs.exists(`${config.stateDir}/statev2.sqlite`)).toBe(false);
    }),
  );
});

it.effect("rejects duplicate hub previews and rechecks pending additions at approval", () =>
  Effect.gen(function* () {
    const service = yield* Config.MtalkConfigService;
    const file = (yield* ServerConfig.ServerConfig).stateDir + "/sample-key";
    yield* (yield* FileSystem.FileSystem).writeFileString(file, "fixture-key", { mode: 0o600 });
    const draft = (id: string, url: string) => ({
      scope: "serverSettings" as const,
      path: "usageLimitSources." + id,
      value: { kind: "cliproxy", url, managementKeyFile: file },
    });
    const caller = { ...agent, canReadFiles: true };
    const trusted = { ...owner, canReadFiles: true };
    const alias = draft("alias", "http://localhost:8317/management.html");
    const pendingAlias = pending(yield* service.update(alias, caller));
    const hub = pending(yield* service.update(draft("hub", "http://127.0.0.1:8317"), caller));
    const created = applied(yield* service.confirm(hub, trusted));
    yield* refused(service.update({ ...alias, validateOnly: true }, caller), "invalid");
    yield* refused(service.confirm(pendingAlias, trusted), "conflict");
    expect((yield* service.read(alias)).value).toBeNull();
    yield* service.revert(created.changeId, trusted);
    applied(yield* service.confirm(pendingAlias, trusted));
  }).pipe(Effect.provide(persistentAppTestLayer)),
);

it.effect("tags Tier 1 fleet-synced agent edits and reverts with D5 fleetScope and notes", () =>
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
      const service = yield* Config.MtalkConfigService;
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
