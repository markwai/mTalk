// oxlint-disable-next-line effecttsgo/node-builtin-import -- test manages local temp auth-file and owner-marker JSON files
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- test manages local temp auth-file and owner-marker JSON files
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  LEGACY_HUB_ROUTING_RULES,
  UsageLimitSourceId,
  type ServerSettings,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { NOT_FABLE_EXCLUDED_MODELS } from "@t3tools/shared/mtalk/hubRouting";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as Settings from "../../serverSettings.ts";
import { makeCliproxyApi } from "../../usage/cliproxyApi.ts";
import { makeHubRouting } from "./hubRouting.ts";
import { readHubRoutingFile, saveHubRoutingFile } from "./hubRoutingFile.ts";
import { makeUsageKeyReader } from "./keyFile.ts";
import { UsageListenerOwnership } from "./listenerOwnership.ts";

const CLAUDE_SOURCE = UsageLimitSourceId.make("cliproxy-127.0.0.1-8318");
const REMOTE_SOURCE = UsageLimitSourceId.make("cliproxy-remote");
const DUP_SOURCE = UsageLimitSourceId.make("cliproxy-localhost-8318");

function makeSettingsLayer(initial: ServerSettings) {
  return Layer.effect(
    Settings.ServerSettingsService,
    Effect.gen(function* () {
      const ref = yield* Ref.make(initial);
      return {
        start: Effect.void,
        ready: Effect.void,
        getSettings: Ref.get(ref),
        updateSettings: (patch: Partial<ServerSettings>) =>
          Ref.updateAndGet(ref, (current) => ({ ...current, ...patch })),
        subscribeChanges: Stream.empty,
      } as unknown as Settings.ServerSettingsService["Service"];
    }),
  );
}

it.effect(
  "ranks tiers, applies/releases Fable keeps safely, writes owners marker, and refuses remote/duplicate hubs",
  () =>
    Effect.gen(function* () {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-hub-routing-"));
      const markPath = NodePath.join(tmpDir, "mark.json");
      const devPath = NodePath.join(tmpDir, "dev.json");
      const customPath = NodePath.join(tmpDir, "custom.json");
      const ownersPath = NodePath.join(tmpDir, "hub-routing-owners.json");

      NodeFS.writeFileSync(
        markPath,
        JSON.stringify({ access_token: "secret-never-read", excluded_models: [] }),
      );
      NodeFS.writeFileSync(
        devPath,
        JSON.stringify({ access_token: "secret-never-read", excluded_models: [] }),
      );
      NodeFS.writeFileSync(customPath, JSON.stringify({ excluded_models: ["*opus*"] }));

      const patches: Array<{
        name: string;
        priority?: number;
        excluded_models?: readonly string[] | null;
      }> = [];
      let editDuringRelease = false;
      const authState = {
        mark: { priority: 50, disabled: false, cooldowns: [] as unknown[] },
        dev: { priority: 100, disabled: false, cooldowns: [] as unknown[] },
        custom: { priority: 90, disabled: false, cooldowns: [] as unknown[] },
      };

      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const futureReset = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 24 * 3_600_000));
      const soonReset = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 2 * 3_600_000));

      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const url = new URL(request.url);
          const respond = (body: unknown, status = 200) =>
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(body), {
                status,
                headers: { "content-type": "application/json" },
              }),
            );
          if (url.pathname.endsWith("/auth-files") && request.method === "GET") {
            return respond({
              files: [
                {
                  id: "mark.json",
                  name: "mark.json",
                  auth_index: "idx-mark",
                  provider: "claude",
                  email: "mark1@example.com",
                  source: "file",
                  path: markPath,
                  disabled: authState.mark.disabled,
                  priority: authState.mark.priority,
                  cooldowns: authState.mark.cooldowns,
                },
                {
                  id: "dev.json",
                  name: "dev.json",
                  auth_index: "idx-dev",
                  provider: "claude",
                  email: "dev1@example.com",
                  source: "file",
                  path: devPath,
                  disabled: false,
                  priority: authState.dev.priority,
                  cooldowns: authState.dev.cooldowns,
                },
                {
                  id: "custom.json",
                  name: "custom.json",
                  auth_index: "idx-custom",
                  provider: "claude",
                  email: "mark2@example.com",
                  source: "file",
                  path: customPath,
                  disabled: false,
                  priority: authState.custom.priority,
                  cooldowns: authState.custom.cooldowns,
                },
              ],
            });
          }
          if (url.pathname.endsWith("/auth-files/fields") && request.method === "PATCH") {
            const text =
              request.body._tag === "Uint8Array"
                ? new TextDecoder().decode(request.body.body)
                : "{}";
            const payload = JSON.parse(text) as {
              name: string;
              priority?: number;
              excluded_models?: readonly string[] | null;
            };
            patches.push(payload);
            const targetPath =
              payload.name === "mark.json"
                ? markPath
                : payload.name === "dev.json"
                  ? devPath
                  : customPath;
            const targetState =
              payload.name === "mark.json"
                ? authState.mark
                : payload.name === "dev.json"
                  ? authState.dev
                  : authState.custom;
            if (payload.priority !== undefined) targetState.priority = payload.priority;
            if (Object.hasOwn(payload, "excluded_models")) {
              const disk = JSON.parse(NodeFS.readFileSync(targetPath, "utf8")) as Record<
                string,
                unknown
              >;
              disk.excluded_models = payload.excluded_models;
              NodeFS.writeFileSync(targetPath, JSON.stringify(disk));
              if (editDuringRelease && payload.excluded_models === null) {
                editDuringRelease = false;
                const other = targetPath === markPath ? customPath : markPath;
                NodeFS.writeFileSync(other, JSON.stringify({ excluded_models: ["*manual*"] }));
              }
            }
            return respond({ status: "ok" });
          }
          if (url.pathname.endsWith("/api-call") && request.method === "POST") {
            const text =
              request.body._tag === "Uint8Array"
                ? new TextDecoder().decode(request.body.body)
                : "{}";
            const payload = JSON.parse(text) as { auth_index: string };
            const body =
              payload.auth_index === "idx-mark"
                ? {
                    limits: [
                      { kind: "weekly_all", percent: 80, resets_at: futureReset },
                      {
                        kind: "weekly_scoped",
                        percent: 15,
                        resets_at: futureReset,
                        scope: { model: { display_name: "Fable" } },
                      },
                    ],
                  }
                : payload.auth_index === "idx-custom"
                  ? {
                      limits: [
                        { kind: "weekly_all", percent: 82, resets_at: futureReset },
                        {
                          kind: "weekly_scoped",
                          percent: 10,
                          resets_at: futureReset,
                          scope: { model: { display_name: "Fable" } },
                        },
                      ],
                    }
                  : {
                      limits: [
                        { kind: "weekly_all", percent: 10, resets_at: soonReset },
                        {
                          kind: "weekly_scoped",
                          percent: 0,
                          resets_at: soonReset,
                          scope: { model: { display_name: "Fable" } },
                        },
                      ],
                    };
            return respond({ status_code: 200, body: JSON.stringify(body) });
          }
          return respond({ models: [] });
        }),
      );

      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        usageLimitSources: {
          [CLAUDE_SOURCE]: {
            kind: "cliproxy",
            enabled: true,
            url: "http://127.0.0.1:8318",
            managementKey: "test-key",
            label: "Claude hub",
          },
          [DUP_SOURCE]: {
            kind: "cliproxy",
            enabled: true,
            url: "http://localhost:8318/management.html",
            managementKey: "test-key",
            label: "Dup hub",
          },
          [REMOTE_SOURCE]: {
            kind: "cliproxy",
            enabled: true,
            url: "https://hub.example.com",
            managementKey: "remote-key",
            label: "Remote hub",
          },
          [UsageLimitSourceId.make("other-listener")]: {
            kind: "cliproxy",
            enabled: true,
            url: "https://127.0.0.2:8318",
            managementKey: "test-key",
          },
        },
      };

      try {
        const api = yield* makeCliproxyApi.pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provide(NodeCrypto.layerDigest),
        );
        const lock = yield* Semaphore.make(1);
        const snapshotsRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
        const publishedReads: string[] = [];
        const localPatches: Array<{
          readonly id: UsageLimitSourceId;
          readonly updates: ReadonlyMap<
            string,
            { readonly priority?: number | undefined; readonly keptForFable?: boolean | undefined }
          >;
        }> = [];
        const routing = yield* makeHubRouting({
          api,
          lock,
          readManagementKey: (config) =>
            Effect.succeed(typeof config.managementKey === "string" ? config.managementKey : ""),
          getSnapshots: Ref.get(snapshotsRef),
          publishSourceSnapshot: (id) =>
            Effect.sync(() => {
              publishedReads.push(id);
            }),
          patchLocalStates: (id, updates) =>
            Effect.sync(() => {
              localPatches.push({ id, updates });
            }),
          allowInDev: true,
          startBackgroundLoops: false,
          ownersFilePath: ownersPath,
        }).pipe(
          Effect.provide(makeSettingsLayer(settings)),
          Effect.provideService(HostProcess.UserId, 501),
          Effect.provideService(UsageListenerOwnership, {
            owners: () => Effect.succeed([501]),
          }),
        );

        const saved = yield* routing.savePolicy({
          enabled: true,
          tiers: { claude: ["mark*"], codex: ["mark*"] },
          fableReserve: true,
        });

        const localHub = saved.hubs.find((h) => h.sourceId === CLAUDE_SOURCE);
        const dupHub = saved.hubs.find((h) => h.sourceId === DUP_SOURCE);
        const remoteHub = saved.hubs.find((h) => h.sourceId === REMOTE_SOURCE);
        expect(localHub?.eligible).toBe(true);
        expect(dupHub?.reason).toBe("duplicate");
        expect(remoteHub?.reason).toBe("remote");
        expect(saved.hubs.find((h) => h.sourceId === "other-listener")?.reason).toBe("remote");

        // mark* accounts outrank dev1 even though dev1 resets sooner; mark.json gets kept for Fable, custom.json untouched!
        expect(localHub?.accounts.map((a) => a.id)).toEqual([
          "custom.json",
          "mark.json",
          "dev.json",
        ]);
        expect(localHub?.accounts.find((a) => a.id === "mark.json")?.keptForFable).toBe(true);
        expect(localHub?.accounts.find((a) => a.id === "custom.json")?.keptForFable).toBe(false);
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);
        expect(JSON.parse(NodeFS.readFileSync(customPath, "utf8")).excluded_models).toEqual([
          "*opus*",
        ]);

        // Ownership marker recorded for port 8318 with paused=false.
        const owners = JSON.parse(NodeFS.readFileSync(ownersPath, "utf8"));
        expect(owners.hubs["8318"].paused).toBe(false);

        // Re-running with no changes emits zero additional PATCH writes and zero local state patches.
        const beforeCount = patches.length;
        const beforeLocalPatches = localPatches.length;
        yield* routing.runFullPass();
        expect(patches.length).toBe(beforeCount);
        expect(localPatches.length).toBe(beforeLocalPatches);

        // Turning off a kept Claude account clears its keptForFable badge via patchLocalStates.
        authState.mark.disabled = true;
        yield* routing.runFullPass();
        expect(localPatches.at(-1)?.updates.get("mark.json")?.keptForFable).toBe(false);
        authState.mark.disabled = false;
        yield* routing.runFullPass();

        authState.mark.priority = 1;
        NodeFS.renameSync(ownersPath, ownersPath + ".bak");
        NodeFS.mkdirSync(ownersPath);
        yield* routing.savePolicy({
          enabled: true,
          tiers: { claude: ["mark*"], codex: ["mark*"] },
          fableReserve: true,
          rules: { reserveAt: 70, claudeOutAt: 98, codexOutAt: 95, excludedModels: ["*sonnet*"] },
        });
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);
        expect(authState.mark.priority).toBe(990);
        expect(patches.at(-1)).toEqual({ name: "mark.json", priority: 990 });
        NodeFS.rmdirSync(ownersPath);
        NodeFS.renameSync(ownersPath + ".bak", ownersPath);
        yield* routing.runFullPass();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          "*sonnet*",
        ]);
        // Quick unkeep via localhost alias releases mark.json, refreshes models via publishSourceSnapshot, and updates snapshot immediately.
        authState.dev.cooldowns = [
          {
            model_key: "claude-opus-5-5",
            retry_at: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 2 * 3_600_000)),
          },
        ];
        const publishedBeforeUnkeep = publishedReads.length;
        const released = yield* routing.runQuickUnkeep("http://localhost:8318");
        expect(released).toBe(true);
        expect(publishedReads.length).toBeGreaterThan(publishedBeforeUnkeep);
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toBeNull();
        const afterUnkeep = yield* routing.getSnapshot();
        expect(
          afterUnkeep.hubs
            .find((h) => h.sourceId === CLAUDE_SOURCE)
            ?.accounts.find((a) => a.id === "mark.json")?.keptForFable,
        ).toBe(false);
        // Custom exclusion is still untouched.
        expect(JSON.parse(NodeFS.readFileSync(customPath, "utf8")).excluded_models).toEqual([
          "*opus*",
        ]);

        // The owner can edit the other login while the first release is in flight.
        const reserve = {
          enabled: true,
          tiers: { claude: ["mark*"], codex: [] },
          fableReserve: true,
          rules: { reserveAt: 70, claudeOutAt: 98, codexOutAt: 95, excludedModels: ["*sonnet*"] },
        };
        const holds = () =>
          [markPath, customPath].map(
            (path) => JSON.parse(NodeFS.readFileSync(path, "utf8")).excluded_models,
          );
        for (const mode of ["active", "cleanup", "quick"]) {
          for (const path of [markPath, customPath]) NodeFS.writeFileSync(path, "{}");
          authState.dev.cooldowns = [];
          yield* routing.savePolicy(reserve);
          expect(holds()).toEqual([["*sonnet*"], ["*sonnet*"]]);
          editDuringRelease = true;
          if (mode === "quick") {
            authState.dev.cooldowns = [{ model_key: "claude-opus-5-5", retry_at: soonReset }];
            yield* routing.runQuickUnkeep();
          } else {
            yield* routing.savePolicy({
              ...reserve,
              enabled: mode === "active",
              fableReserve: false,
            });
          }
          expect.soft(holds(), mode).toEqual(expect.arrayContaining([null, ["*manual*"]]));
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "enforces dev-server isolation, IPv6 ownership, UID fail-closed, pause/disable/remove cleanup, and failed PATCH accuracy",
  () =>
    Effect.gen(function* () {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-hub-routing-edge-"));
      const markPath = NodePath.join(tmpDir, "mark.json");
      const devPath = NodePath.join(tmpDir, "dev.json");
      const ownersPath = NodePath.join(tmpDir, "hub-routing-owners.json");

      NodeFS.writeFileSync(markPath, JSON.stringify({ excluded_models: [] }));
      NodeFS.writeFileSync(devPath, JSON.stringify({ excluded_models: [] }));

      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const futureReset = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 24 * 3_600_000));
      const soonReset = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 2 * 3_600_000));

      const otherPath = NodePath.join(tmpDir, "sibling.json");
      let splitListeners = false;
      let failPatches = false;
      let replaceDuringRead = false;
      let missingLogin = false;
      let apiCalls = 0;
      let disableSpareDuringRead = false;
      let spareDisabled = false;
      let requiredKey: string | undefined;
      let rotatedFileKey: string | undefined;
      let changeOnVerification: "key" | "pause" | undefined;
      let pausedDuringVerification = false;
      let failRecheck: "after-read" | "now" | undefined;
      const login = {
        auth_index: "idx-mark",
        email: "mark1@example.com",
        disabled: false,
        created_at: "2026-12-10T00:00:00Z",
      };
      let failAuth = false;
      let ownerUids: number[] = [501];
      let sawIpv6Check = false;
      const patches: Array<{ name: string; excluded_models?: readonly string[] | null }> = [];
      const authState = { mark: { priority: 50 }, dev: { priority: 100 } };

      const lock = yield* Semaphore.make(1);
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          apiCalls += 1;
          const url = new URL(request.url);
          const loginPath = splitListeners && url.hostname === "[::1]" ? otherPath : markPath;
          const respond = (body: unknown, status = 200) =>
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(body), {
                status,
                headers: { "content-type": "application/json" },
              }),
            );
          if (
            failAuth ||
            (requiredKey && request.headers.authorization !== `Bearer ${requiredKey}`)
          )
            return respond({ error: "unauthorized" }, 401);
          if (url.pathname.endsWith("/auth-files") && request.method === "GET") {
            if (failRecheck === "now") return respond({}, 503);
            if (
              changeOnVerification &&
              (yield* lock.withPermitsIfAvailable(1)(Effect.void))._tag === "None"
            ) {
              if (changeOnVerification === "key") rotatedFileKey = "changed-while-listing";
              else pausedDuringVerification = true;
            }
            return respond({
              files: [
                {
                  id: "mark.json",
                  name: "mark.json",
                  ...login,
                  provider: "claude",
                  source: "file",
                  path: loginPath,
                  priority: authState.mark.priority,
                  cooldowns: [],
                },
                {
                  id: "dev.json",
                  name: "dev.json",
                  auth_index: "idx-dev",
                  provider: "claude",
                  email: "dev1@example.com",
                  source: "file",
                  path: devPath,
                  disabled: spareDisabled,
                  priority: authState.dev.priority,
                  cooldowns: [],
                },
              ].filter((file) => !missingLogin || file.id !== "mark.json"),
            });
          }
          if (url.pathname.endsWith("/auth-files/fields") && request.method === "PATCH") {
            if (failPatches) return respond({ error: "patch failed" }, 500);
            const text =
              request.body._tag === "Uint8Array"
                ? new TextDecoder().decode(request.body.body)
                : "{}";
            const payload = JSON.parse(text) as {
              name: string;
              priority?: number;
              excluded_models?: readonly string[] | null;
            };
            patches.push(payload);
            const targetPath = payload.name === "mark.json" ? loginPath : devPath;
            const targetState = payload.name === "mark.json" ? authState.mark : authState.dev;
            if (payload.priority !== undefined) targetState.priority = payload.priority;
            if (Object.hasOwn(payload, "excluded_models")) {
              const disk = JSON.parse(NodeFS.readFileSync(targetPath, "utf8")) as Record<
                string,
                unknown
              >;
              disk.excluded_models = payload.excluded_models;
              NodeFS.writeFileSync(targetPath, JSON.stringify(disk));
            }
            return respond({ status: "ok" });
          }
          if (url.pathname.endsWith("/api-call") && request.method === "POST") {
            if (replaceDuringRead) login.auth_index = "changed-during-read";
            if (disableSpareDuringRead) spareDisabled = true;
            if (failRecheck === "after-read") failRecheck = "now";
            const text =
              request.body._tag === "Uint8Array"
                ? new TextDecoder().decode(request.body.body)
                : "{}";
            const payload = JSON.parse(text) as { auth_index: string };
            const body =
              payload.auth_index === "idx-mark"
                ? {
                    limits: [
                      { kind: "weekly_all", percent: 80, resets_at: futureReset },
                      {
                        kind: "weekly_scoped",
                        percent: 10,
                        resets_at: futureReset,
                        scope: { model: { display_name: "Fable" } },
                      },
                    ],
                  }
                : {
                    limits: [
                      { kind: "weekly_all", percent: 15, resets_at: soonReset },
                      {
                        kind: "weekly_scoped",
                        percent: 0,
                        resets_at: soonReset,
                        scope: { model: { display_name: "Fable" } },
                      },
                    ],
                  };
            return respond({ status_code: 200, body: JSON.stringify(body) });
          }
          return respond({ models: [] });
        }),
      );

      const IPV6_SOURCE = UsageLimitSourceId.make("cliproxy-ipv6-8319");
      const settingsRef = yield* Ref.make<ServerSettings>({
        ...DEFAULT_SERVER_SETTINGS,
        usageLimitSources: {
          [IPV6_SOURCE]: {
            kind: "cliproxy",
            enabled: true,
            url: "http://[::1]:8319",
            managementKey: "test-key",
            label: "IPv6 hub",
          },
        },
      });
      const settingsLayer = Layer.succeed(Settings.ServerSettingsService, {
        start: Effect.void,
        ready: Effect.void,
        getSettings: Ref.get(settingsRef).pipe(
          Effect.map((s) => (pausedDuringVerification ? { ...s, mtalkHubRoutingPaused: true } : s)),
        ),
        updateSettings: (patch: Partial<ServerSettings>) =>
          Ref.updateAndGet(settingsRef, (current) => ({ ...current, ...patch })),
        subscribeChanges: Stream.empty,
      } as unknown as Settings.ServerSettingsService["Service"]);

      try {
        const api = yield* makeCliproxyApi.pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provide(NodeCrypto.layerDigest),
        );

        // 1. Dev-server isolation (no ServerConfig provided, allowInDev omitted): zero writes & no owners file.
        const devRouting = yield* makeHubRouting({
          api,
          lock,
          readManagementKey: () => Effect.succeed("test-key"),
          getSnapshots: Effect.succeed([]),
          publishSourceSnapshot: () => Effect.void,
          patchLocalStates: () => Effect.void,
          startBackgroundLoops: false,
          ownersFilePath: ownersPath,
        }).pipe(
          Effect.provide(settingsLayer),
          Effect.provideService(HostProcess.UserId, 501),
          Effect.provideService(UsageListenerOwnership, {
            owners: () => Effect.succeed([501]),
          }),
        );
        const devSnap = yield* devRouting.savePolicy({
          enabled: true,
          tiers: { claude: ["mark*"], codex: [] },
          fableReserve: true,
        });
        expect(devSnap.devServerBlocked).toBe(true);
        expect(patches).toHaveLength(0);
        expect(NodeFS.existsSync(ownersPath)).toBe(false);

        // 2. Production-allowed router: IPv6 [::1] passes includeIpv6: true and routes cleanly.
        const retargetPatches: Array<{
          readonly id: UsageLimitSourceId;
          readonly updates: ReadonlyMap<
            string,
            { readonly priority?: number | undefined; readonly keptForFable?: boolean | undefined }
          >;
        }> = [];
        const makeRouting = makeHubRouting({
          api,
          lock,
          readManagementKey: (config) =>
            Effect.succeed(
              rotatedFileKey ??
                (typeof config.managementKey === "string" ? config.managementKey : ""),
            ),
          getSnapshots: Effect.succeed([]),
          publishSourceSnapshot: () => Effect.void,
          patchLocalStates: (id, updates) =>
            Effect.sync(() => {
              retargetPatches.push({ id, updates });
            }),
          allowInDev: true,
          startBackgroundLoops: false,
          ownersFilePath: ownersPath,
        }).pipe(
          Effect.provide(settingsLayer),
          Effect.provideService(HostProcess.UserId, 501),
          Effect.provideService(UsageListenerOwnership, {
            owners: (_port, opts) => {
              if (opts?.includeIpv6) sawIpv6Check = true;
              return Effect.succeed(opts?.includeIpv6 || splitListeners ? ownerUids : []);
            },
          }),
        );

        const routing = yield* makeRouting;
        // 2a. Failed PATCH must NOT claim keptForFable or advance appliedPolicySavedAt.
        failPatches = true;
        const failedSnap = yield* routing.savePolicy({
          enabled: true,
          tiers: { claude: ["mark*"], codex: [] },
          fableReserve: true,
        });
        expect(sawIpv6Check).toBe(true);
        const failedHub = failedSnap.hubs.find((h) => h.sourceId === IPV6_SOURCE);
        expect(failedHub?.lastError).toBeTruthy();
        expect(failedHub?.appliedPolicySavedAt).toBeUndefined();
        expect(failedHub?.accounts.find((a) => a.id === "mark.json")?.keptForFable).toBe(false);
        expect(NodeFS.existsSync(ownersPath)).toBe(false);

        // 2b. Succeeding pass keeps mark.json and claims port 8319.
        failPatches = false;
        const okSnap = yield* routing.runNow({});
        const okHub = okSnap.hubs.find((h) => h.sourceId === IPV6_SOURCE);
        expect(okHub?.lastError).toBeUndefined();
        expect(okHub?.appliedPolicySavedAt).toBe(okSnap.policy.savedAt);
        expect(okHub?.accounts.find((a) => a.id === "mark.json")?.keptForFable).toBe(true);
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8319"].paused).toBe(false);

        // 2c. Transient listener disappearance (ownership-unverified) makes zero writes and preserves owner marker.
        ownerUids = [];
        const patchCountBeforeDown = patches.length;
        const downSnap = yield* routing.runNow({});
        expect(downSnap.hubs.find((h) => h.sourceId === IPV6_SOURCE)?.reason).toBe(
          "ownership-unverified",
        );
        expect(patches.length).toBe(patchCountBeforeDown);
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8319"]).toBeDefined();
        ownerUids = [501];

        // 2d. Pause when hub returns 401 must report error and NOT claim paused=true.
        failAuth = true;
        yield* Ref.update(settingsRef, (s) => ({ ...s, mtalkHubRoutingPaused: true }));
        const pausedFailSnap = yield* routing.runNow({});
        expect(pausedFailSnap.hubs.find((h) => h.sourceId === IPV6_SOURCE)?.lastError).toBeTruthy();
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8319"].paused).toBe(false);

        // 2e. Pause when hub is reachable (with updated key clearing the 401 circuit breaker) releases keep and writes paused=true.
        failAuth = false;
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: {
            [IPV6_SOURCE]: {
              ...s.usageLimitSources[IPV6_SOURCE]!,
              managementKey: "test-key-updated",
            },
          },
        }));
        // The old key still works at the hub. Rotate during the last account check under the lock.
        changeOnVerification = "key";
        const beforeRotation = patches.length;
        const stale = yield* routing.runNow({});
        expect(patches).toHaveLength(beforeRotation);
        expect(stale.hubs[0]?.lastError).toContain("Could not verify exclusions");
        changeOnVerification = undefined;
        const pausedOkSnap = yield* routing.runNow({});
        rotatedFileKey = undefined;
        expect(
          pausedOkSnap.hubs.find((h) => h.sourceId === IPV6_SOURCE)?.lastError,
        ).toBeUndefined();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toBeNull();
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8319"].paused).toBe(true);

        // 2f. A disabled login cannot be released until it returns, even across a restart.
        yield* Ref.update(settingsRef, (s) => ({ ...s, mtalkHubRoutingPaused: false }));
        for (const change of ["key", "pause"] as const) {
          changeOnVerification = change;
          const before = patches.length;
          yield* routing.runFullPass();
          expect(patches, change).toHaveLength(before);
          expect(pausedDuringVerification || !!rotatedFileKey).toBe(true);
          changeOnVerification = undefined;
          pausedDuringVerification = false;
          rotatedFileKey = undefined;
        }
        yield* routing.runFullPass();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);
        spareDisabled = true;
        changeOnVerification = "key";
        const beforeQuick = patches.length;
        expect(yield* routing.runQuickUnkeep()).toBe(false);
        expect(rotatedFileKey).toBeDefined();
        expect(patches).toHaveLength(beforeQuick);
        changeOnVerification = undefined;
        rotatedFileKey = undefined;
        spareDisabled = false;
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: {
            [IPV6_SOURCE]: { ...s.usageLimitSources[IPV6_SOURCE]!, enabled: false },
          },
        }));
        login.disabled = true;
        yield* routing.runFullPass();
        const afterDisable = yield* makeRouting;
        yield* afterDisable.runFullPass();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual(
          NOT_FABLE_EXCLUDED_MODELS,
        );
        login.disabled = false;
        yield* afterDisable.runFullPass();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toBeNull();
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8319"]).toBeUndefined();

        // A custom keep survives a loopback alias edit and a failed policy change.
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: {
            [IPV6_SOURCE]: { ...s.usageLimitSources[IPV6_SOURCE]!, enabled: true },
          },
        }));
        const customPolicy = {
          enabled: true,
          tiers: { claude: ["mark*"], codex: [] },
          fableReserve: true,
          rules: { reserveAt: 70, claudeOutAt: 98, codexOutAt: 95, excludedModels: ["*sonnet*"] },
        };
        yield* routing.savePolicy(customPolicy);
        const marker = NodeFS.readFileSync(ownersPath, "utf8");
        const customKeep = JSON.parse(marker).hubs["8319"].exclusions;
        expect(customKeep).toMatchObject([{ models: ["*sonnet*"] }]);
        expect(marker).not.toContain(login.email);
        expect(marker).not.toContain(login.auth_index);
        expect(marker).not.toContain("mark.json");
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: {
            [IPV6_SOURCE]: { ...s.usageLimitSources[IPV6_SOURCE]!, url: "http://localhost:8319/" },
          },
        }));
        const alias = yield* routing.runNow({});
        expect(alias.hubs[0]?.accounts.find((a) => a.id === "mark.json")?.keptForFable).toBe(true);
        const beforeRecheck = patches.length;
        const beforeLocal = retargetPatches.length;
        failRecheck = "after-read";
        const unverified = yield* routing.savePolicy({ ...customPolicy, fableReserve: false });
        expect(unverified.hubs[0]?.lastError).toContain("Could not verify exclusions");
        expect(unverified.hubs[0]?.accounts.find((a) => a.id === "mark.json")?.keptForFable).toBe(
          true,
        );
        expect(patches).toHaveLength(beforeRecheck);
        expect(retargetPatches).toHaveLength(beforeLocal);
        failRecheck = undefined;
        failPatches = true;
        const failedChange = yield* routing.savePolicy({
          ...customPolicy,
          rules: { ...customPolicy.rules, excludedModels: ["*opus*"] },
        });
        expect(failedChange.hubs[0]?.lastError).toBeTruthy();
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8319"].exclusions).toEqual(
          customKeep,
        );
        // Removal retains the claim until cleanup succeeds.
        yield* Ref.update(settingsRef, (s) => ({ ...s, usageLimitSources: {} }));
        yield* routing.runFullPass();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          "*sonnet*",
        ]);
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8319"]).toBeDefined();
        failPatches = false;
        yield* routing.runFullPass();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toBeNull();
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8319"]).toBeUndefined();

        const source = {
          kind: "cliproxy" as const,
          enabled: true,
          url: "http://localhost:8319/",
          managementKey: "test-key-updated",
        };
        const configure = (enabled: boolean) =>
          Ref.update(settingsRef, (s) => ({
            ...s,
            mtalkHubRoutingPaused: false,
            usageLimitSources: { [IPV6_SOURCE]: { ...source, enabled } },
          }));
        const exclusions = () => JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models;
        const restore = () =>
          NodeFS.writeFileSync(markPath, JSON.stringify({ excluded_models: [] }));
        const off = { ...customPolicy, fableReserve: false };
        // Installed v1 hubs recorded only the original endpoint for default reservations.
        const legacy = {
          rules: LEGACY_HUB_ROUTING_RULES,
          enabled: true,
          tiers: { claude: ["mark*"], codex: [] },
          fableReserve: true,
        };
        const successor = UsageLimitSourceId.make("successor");
        for (const stop of ["disabled", "paused", "off", "restart", "restore"]) {
          yield* configure(true);
          yield* routing.savePolicy(legacy);
          expect(exclusions()).toEqual(NOT_FABLE_EXCLUDED_MODELS);
          const installed = JSON.parse(NodeFS.readFileSync(ownersPath, "utf8"));
          delete installed.hubs["8319"].exclusions;
          NodeFS.writeFileSync(ownersPath, JSON.stringify(installed));
          if (stop === "restore") {
            yield* Ref.update(settingsRef, (s) => ({ ...s, usageLimitSources: {} }));
            const fresh = yield* makeRouting;
            yield* fresh.runFullPass();
            yield* Ref.update(settingsRef, (s) => ({
              ...s,
              mtalkHubRoutingPaused: true,
              usageLimitSources: { [successor]: source },
            }));
            yield* fresh.runFullPass();
            expect(exclusions(), stop).toBeNull();
            continue;
          }
          yield* Ref.update(settingsRef, (s) => ({
            ...s,
            mtalkHubRoutingPaused: stop === "paused",
            usageLimitSources: { [successor]: { ...source, enabled: stop !== "disabled" } },
          }));
          if (stop === "paused") {
            ownerUids = [];
            yield* routing.runFullPass();
            expect(exclusions()).toEqual(NOT_FABLE_EXCLUDED_MODELS);
            ownerUids = [501];
          }
          if (stop === "restart") {
            const fresh = yield* makeRouting;
            yield* Ref.update(settingsRef, (s) => ({ ...s, usageLimitSources: {} }));
            yield* fresh.runFullPass();
          } else if (stop === "off") {
            yield* routing.savePolicy({ ...legacy, enabled: false });
          } else {
            yield* routing.runFullPass();
          }
          expect(exclusions(), stop).toBeNull();
        }
        yield* configure(true);
        const beforeSpareLoss = patches.length;
        disableSpareDuringRead = true;
        yield* routing.savePolicy(customPolicy);
        expect(patches).toHaveLength(beforeSpareLoss);
        disableSpareDuringRead = false;
        spareDisabled = false;
        yield* routing.runFullPass();
        missingLogin = true;
        yield* routing.savePolicy(off);
        expect(exclusions()).toEqual(["*sonnet*"]);
        missingLogin = false;
        const afterOmission = yield* makeRouting;
        yield* configure(false);
        yield* afterOmission.runFullPass();
        expect(exclusions()).toBeNull();

        yield* configure(true);
        yield* routing.savePolicy(customPolicy);
        missingLogin = true;
        yield* configure(false);
        yield* routing.runFullPass();
        const afterCleanup = apiCalls;
        const disabledRouter = yield* makeRouting;
        yield* disabledRouter.runFullPass();
        expect(apiCalls).toBe(afterCleanup);
        missingLogin = false;
        yield* configure(true);
        yield* disabledRouter.savePolicy(off);
        expect(exclusions()).toBeNull();

        yield* routing.savePolicy(customPolicy);
        expect(exclusions()).toEqual(["*sonnet*"]);
        login.auth_index = "replacement";
        login.email = "replacement@example.com";
        yield* routing.runQuickUnkeep();
        expect(
          (yield* routing.getSnapshot()).hubs[0]?.accounts.find((row) => row.id === "mark.json")
            ?.keptForFable,
        ).toBe(false);
        expect(exclusions()).toEqual(["*sonnet*"]);
        const replacement = UsageLimitSourceId.make("replacement");
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: { [replacement]: source },
        }));
        yield* routing.savePolicy(off);
        expect(exclusions()).toEqual(["*sonnet*"]);
        login.auth_index = "idx-mark";
        login.email = "mark1@example.com";
        yield* configure(true);
        yield* routing.runFullPass();
        expect(exclusions()).toEqual(["*sonnet*"]);

        restore();
        yield* routing.savePolicy(customPolicy);
        expect(exclusions()).toEqual(["*sonnet*"]);
        NodeFS.writeFileSync(markPath, JSON.stringify({ excluded_models: ["*other*"] }));
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: { [replacement]: source },
        }));
        yield* routing.runQuickUnkeep();
        NodeFS.writeFileSync(markPath, JSON.stringify({ excluded_models: ["*sonnet*"] }));
        yield* configure(true);
        yield* routing.savePolicy(off);
        expect(exclusions()).toEqual(["*sonnet*"]);

        restore();
        yield* routing.savePolicy(customPolicy);
        replaceDuringRead = true;
        yield* routing.savePolicy(off);
        expect(exclusions()).toEqual(["*sonnet*"]);
        replaceDuringRead = false;
        login.auth_index = "idx-mark";
        yield* routing.runFullPass();
        expect(exclusions()).toEqual(["*sonnet*"]);

        restore();
        yield* routing.savePolicy(customPolicy);
        login.disabled = true;
        yield* configure(false);
        yield* routing.runFullPass();
        expect(exclusions()).toEqual(["*sonnet*"]);
        login.disabled = false;
        yield* routing.runFullPass();
        expect(exclusions()).toBeNull();

        yield* configure(true);
        yield* routing.savePolicy(customPolicy);
        login.disabled = true;
        yield* routing.savePolicy({ ...customPolicy, enabled: false });
        expect(exclusions()).toEqual(["*sonnet*"]);
        login.disabled = false;
        yield* routing.runFullPass();
        expect(exclusions()).toBeNull();

        yield* routing.savePolicy(customPolicy);
        login.created_at = "2026-12-11T00:00:00Z";
        const restarted = yield* makeRouting;
        yield* Ref.update(settingsRef, (s) => ({ ...s, usageLimitSources: {} }));
        yield* restarted.runFullPass();
        expect(exclusions()).toBeNull();

        yield* configure(true);
        yield* restarted.savePolicy(customPolicy);
        yield* Ref.update(settingsRef, (s) => ({ ...s, usageLimitSources: {} }));
        const missingSource = yield* makeRouting;
        yield* missingSource.runFullPass();
        expect(exclusions()).toEqual(["*sonnet*"]);
        yield* configure(true);
        yield* missingSource.savePolicy(off);
        expect(exclusions()).toBeNull();

        yield* missingSource.savePolicy(customPolicy);
        requiredKey = "rotated-key";
        yield* configure(false);
        yield* missingSource.runFullPass();
        expect(exclusions()).toEqual(["*sonnet*"]);
        source.managementKey = requiredKey;
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: { [replacement]: { ...source, enabled: false } },
        }));
        failPatches = true;
        yield* missingSource.runFullPass();
        failPatches = false;
        yield* Ref.update(settingsRef, (s) => ({ ...s, usageLimitSources: {} }));
        yield* missingSource.runFullPass();
        expect(exclusions()).toBeNull();

        // The UID, port, login and lists can all match across distinct IPv4 and IPv6 hubs.
        splitListeners = true;
        for (const patterns of [["*sonnet*"], NOT_FABLE_EXCLUDED_MODELS]) {
          const original = { ...source, url: "http://127.0.0.1:8319" };
          yield* Ref.update(settingsRef, (s) => ({
            ...s,
            usageLimitSources: { [IPV6_SOURCE]: original },
          }));
          yield* missingSource.savePolicy({
            ...customPolicy,
            rules: { ...customPolicy.rules, excludedModels: [...patterns] },
          });
          expect(exclusions()).toEqual(patterns);
          NodeFS.writeFileSync(otherPath, JSON.stringify({ excluded_models: patterns }));
          yield* Ref.update(settingsRef, (s) => ({
            ...s,
            usageLimitSources: { [replacement]: { ...source, url: "http://[::1]:8319" } },
          }));
          yield* missingSource.savePolicy({ ...off, enabled: false });
          expect(JSON.parse(NodeFS.readFileSync(otherPath, "utf8")).excluded_models).toEqual(
            patterns,
          );
          expect(exclusions()).toBeNull();
        }
        splitListeners = false;
        yield* configure(true);
        const beforeMove = yield* missingSource.savePolicy(customPolicy);
        expect(beforeMove.hubs[0]?.accounts).toHaveLength(2);
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: {
            [IPV6_SOURCE]: { ...source, url: "http://[::1]:8317", managementKey: "" },
          },
        }));
        const afterMove = yield* missingSource.runNow({});
        expect(afterMove.hubs[0]?.lastError).toBeTruthy();
        expect(afterMove.hubs[0]?.accounts).toEqual([]);
        expect(afterMove.hubs[0]?.appliedPolicySavedAt).toBeUndefined();
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "never touches unclaimed hubs when policy is off, protects active sibling hubs from disabled/replaced duplicates, preserves claim on policy-off, and cleans up repointed URLs",
  () =>
    Effect.gen(function* () {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-hub-routing-own-"));
      const markPath = NodePath.join(tmpDir, "mark.json");
      const mark8319Path = NodePath.join(tmpDir, "mark-8319.json");
      const devPath = NodePath.join(tmpDir, "dev.json");
      const ownersPath = NodePath.join(tmpDir, "hub-routing-owners.json");
      // Pre-existing legacy NOT_FABLE keep before mTalk ever opted in.
      NodeFS.writeFileSync(
        markPath,
        JSON.stringify({ excluded_models: [...NOT_FABLE_EXCLUDED_MODELS] }),
      );
      NodeFS.writeFileSync(mark8319Path, JSON.stringify({ excluded_models: [] }));
      NodeFS.writeFileSync(devPath, JSON.stringify({ excluded_models: [] }));

      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const futureReset = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 24 * 3_600_000));
      const soonReset = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 2 * 3_600_000));

      let apiCalls = 0;
      let localOnline = true;
      let loading = false;
      let failNextListing = false;
      const patches: Array<{ name: string; excluded_models?: readonly string[] | null }> = [];
      const authState = { mark: { priority: 100 }, dev: { priority: 90 } };

      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          apiCalls += 1;
          const url = new URL(request.url);
          const respond = (body: unknown, status = 200) =>
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(body), {
                status,
                headers: { "content-type": "application/json" },
              }),
            );
          if (url.pathname.endsWith("/auth-files") && request.method === "GET") {
            if (failNextListing) {
              failNextListing = false;
              return respond({}, 503);
            }
            if (loading) return respond({ files: [] });
            const activeMarkPath =
              url.port === "8319" || url.pathname.startsWith("/second/") ? mark8319Path : markPath;
            return respond({
              files: [
                {
                  id: "mark.json",
                  name: "mark.json",
                  auth_index: "idx-mark",
                  provider: "claude",
                  email: "mark1@example.com",
                  source: "file",
                  path: activeMarkPath,
                  disabled: false,
                  priority: authState.mark.priority,
                  cooldowns: [],
                },
                {
                  id: "dev.json",
                  name: "dev.json",
                  auth_index: "idx-dev",
                  provider: "claude",
                  email: "dev1@example.com",
                  source: "file",
                  path: devPath,
                  disabled: false,
                  priority: authState.dev.priority,
                  cooldowns: [],
                },
              ],
            });
          }
          if (url.pathname.endsWith("/auth-files/fields") && request.method === "PATCH") {
            const text =
              request.body._tag === "Uint8Array"
                ? new TextDecoder().decode(request.body.body)
                : "{}";
            const payload = JSON.parse(text) as {
              name: string;
              priority?: number;
              excluded_models?: readonly string[] | null;
            };
            patches.push(payload);
            const activeMarkPath =
              url.port === "8319" || url.pathname.startsWith("/second/") ? mark8319Path : markPath;
            const targetPath = payload.name === "mark.json" ? activeMarkPath : devPath;
            const targetState = payload.name === "mark.json" ? authState.mark : authState.dev;
            if (payload.priority !== undefined) targetState.priority = payload.priority;
            if (Object.hasOwn(payload, "excluded_models")) {
              const disk = JSON.parse(NodeFS.readFileSync(targetPath, "utf8")) as Record<
                string,
                unknown
              >;
              disk.excluded_models = payload.excluded_models;
              NodeFS.writeFileSync(targetPath, JSON.stringify(disk));
            }
            return respond({ status: "ok" });
          }
          if (url.pathname.endsWith("/api-call") && request.method === "POST") {
            const text =
              request.body._tag === "Uint8Array"
                ? new TextDecoder().decode(request.body.body)
                : "{}";
            const payload = JSON.parse(text) as { auth_index: string };
            const body =
              payload.auth_index === "idx-mark"
                ? {
                    limits: [
                      { kind: "weekly_all", percent: 80, resets_at: futureReset },
                      {
                        kind: "weekly_scoped",
                        percent: 10,
                        resets_at: futureReset,
                        scope: { model: { display_name: "Fable" } },
                      },
                    ],
                  }
                : {
                    limits: [
                      { kind: "weekly_all", percent: 15, resets_at: soonReset },
                      {
                        kind: "weekly_scoped",
                        percent: 0,
                        resets_at: soonReset,
                        scope: { model: { display_name: "Fable" } },
                      },
                    ],
                  };
            return respond({ status_code: 200, body: JSON.stringify(body) });
          }
          return respond({ models: [] });
        }),
      );

      const SRC_A = UsageLimitSourceId.make("hub-a");
      const SRC_B = UsageLimitSourceId.make("hub-b");
      const SRC_DISABLED_DUP = UsageLimitSourceId.make("hub-disabled-dup");
      const settingsRef = yield* Ref.make<ServerSettings>({
        ...DEFAULT_SERVER_SETTINGS,
        usageLimitSources: {
          [SRC_A]: {
            kind: "cliproxy",
            enabled: true,
            url: "http://127.0.0.1:8318",
            managementKey: "test-key",
            label: "Hub A",
          },
          [SRC_DISABLED_DUP]: {
            kind: "cliproxy",
            enabled: false,
            url: "http://localhost:8318",
            managementKey: "",
            label: "Disabled dup",
          },
        },
      });
      const settingsLayer = Layer.succeed(Settings.ServerSettingsService, {
        start: Effect.void,
        ready: Effect.void,
        getSettings: Ref.get(settingsRef),
        updateSettings: (patch: Partial<ServerSettings>) =>
          Ref.updateAndGet(settingsRef, (current) => ({ ...current, ...patch })),
        subscribeChanges: Stream.empty,
      } as unknown as Settings.ServerSettingsService["Service"]);

      try {
        const api = yield* makeCliproxyApi.pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provide(NodeCrypto.layerDigest),
        );
        const lock = yield* Semaphore.make(1);
        const readKey = yield* makeUsageKeyReader.pipe(
          Effect.provideService(HostProcess.UserId, NodeFS.statSync(tmpDir).uid),
        );
        const retargetPatches: Array<{
          readonly id: UsageLimitSourceId;
          readonly endpoint: string;
          readonly updates: ReadonlyMap<
            string,
            { readonly priority?: number | undefined; readonly keptForFable?: boolean | undefined }
          >;
        }> = [];
        const routing = yield* makeHubRouting({
          api,
          lock,
          readManagementKey: (config) =>
            config.managementKeyFile
              ? readKey(config.managementKeyFile)
              : Effect.succeed(
                  typeof config.managementKey === "string" ? config.managementKey : "",
                ),
          getSnapshots: Effect.succeed([]),
          publishSourceSnapshot: () => Effect.void,
          patchLocalStates: (id, updates, endpoint) =>
            Effect.sync(() => {
              retargetPatches.push({ id, updates, endpoint });
            }),
          allowInDev: true,
          startBackgroundLoops: false,
          ownersFilePath: ownersPath,
        }).pipe(
          Effect.provide(settingsLayer),
          Effect.provideService(HostProcess.UserId, 501),
          Effect.provideService(UsageListenerOwnership, {
            owners: () => Effect.succeed(localOnline ? [501] : []),
          }),
        );

        // 1. Default policy (enabled: false) on never-claimed hub: ZERO API calls, legacy NOT_FABLE untouched, no owners file.
        yield* routing.runFullPass();
        expect(apiCalls).toBe(0);
        expect(patches).toHaveLength(0);
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);
        expect(NodeFS.existsSync(ownersPath)).toBe(false);

        // An exact default list alone cannot confer ownership, even after an active pass.
        const noReserve = {
          enabled: true,
          tiers: { claude: ["mark*"], codex: [] },
          fableReserve: false,
        };
        const untouched = yield* routing.savePolicy(noReserve);
        expect(untouched.hubs.find((hub) => hub.sourceId === SRC_A)?.warnings).toContainEqual(
          expect.stringContaining("old Fable restrictions"),
        );
        yield* routing.runFullPass();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual(
          NOT_FABLE_EXCLUDED_MODELS,
        );
        // Installed versions recorded only the original URL and port for their default holds.
        const installed = JSON.parse(NodeFS.readFileSync(ownersPath, "utf8"));
        delete installed.hubs["8318"].exclusions;
        NodeFS.writeFileSync(ownersPath, JSON.stringify(installed));
        loading = true;
        yield* routing.runFullPass();
        loading = false;
        NodeFS.renameSync(markPath, markPath + ".bak");
        yield* routing.runFullPass();
        NodeFS.renameSync(markPath + ".bak", markPath);
        yield* routing.runFullPass();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toBeNull();

        // 2. Enable policy: active SRC_A keeps mark.json; disabled duplicate SRC_DISABLED_DUP must NOT strip keeps or fail.
        const enabledSnap = yield* routing.savePolicy({
          enabled: true,
          tiers: { claude: ["mark*"], codex: [] },
          fableReserve: true,
        });
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);
        expect(
          enabledSnap.hubs.find((h) => h.sourceId === SRC_DISABLED_DUP)?.lastError,
        ).toBeUndefined();

        // 2b. Disable claimed SRC_A while adding an enabled localhost:8318 sibling in the same pass:
        // the disabled-source guard must NOT strip the sibling's keeps.
        const SRC_SIBLING = UsageLimitSourceId.make("hub-sibling");
        const patchesBeforeSiblingSwap = patches.length;
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: {
            [SRC_A]: { ...s.usageLimitSources[SRC_A]!, enabled: false },
            [SRC_SIBLING]: {
              kind: "cliproxy" as const,
              enabled: true,
              url: "http://localhost:8318",
              managementKey: "test-key",
              label: "Hub Sibling",
            },
          },
        }));
        yield* routing.runFullPass();
        expect(
          patches.slice(patchesBeforeSiblingSwap).some((p) => p.excluded_models === null),
        ).toBe(false);
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);

        // 3. Replace SRC_SIBLING with SRC_B on the same port 8318: removal cleanup must NOT strip SRC_B's keeps.
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: {
            [SRC_B]: {
              kind: "cliproxy" as const,
              enabled: true,
              url: "http://127.0.0.1:8318",
              managementKey: "test-key",
              label: "Hub B",
            },
          },
        }));
        yield* routing.runFullPass();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8318"].sourceId).toBe(
          SRC_B,
        );

        // Invalid regex or unsafe backtracking patterns are rejected before persistence.
        const rejected = yield* routing
          .savePolicy({
            enabled: true,
            tiers: { claude: ["/[unclosed/"], codex: [] },
            fableReserve: true,
          })
          .pipe(Effect.flip);
        expect(rejected.message).toContain("Invalid routing pattern");
        const rejectedUnsafe = yield* routing
          .savePolicy({
            enabled: true,
            tiers: { claude: ["/(a+)+/"], codex: [] },
            fableReserve: true,
          })
          .pipe(Effect.flip);
        expect(rejectedUnsafe.message).toContain("unsafe regex");

        // 4. Turn routing policy OFF on claimed hub: releases keeps AND preserves claim with paused=true so legacy script stays retired.
        yield* routing.savePolicy({
          enabled: false,
          tiers: { claude: ["mark*"], codex: [] },
          fableReserve: true,
        });
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toBeNull();
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8318"].paused).toBe(true);

        // 5. Re-enable -> re-apply keep -> retarget SRC_B from local 8318 to local 8319 -> releases 8318 without clearing 8319's kept state!
        yield* routing.savePolicy({
          enabled: true,
          tiers: { claude: ["mark*"], codex: [] },
          fableReserve: true,
        });
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);
        const patchesBeforeLocalMove = retargetPatches.length;
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: {
            [SRC_B]: {
              kind: "cliproxy" as const,
              enabled: true,
              url: "http://127.0.0.1:8319",
              managementKey: "test-key",
              label: "Hub B 8319",
            },
          },
        }));
        yield* routing.runFullPass();
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toBeNull();
        expect(JSON.parse(NodeFS.readFileSync(mark8319Path, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8318"]).toBeUndefined();
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8319"].sourceId).toBe(
          SRC_B,
        );
        // Old-hub cleanup must not wipe SRC_B's new 8319 kept badge or annotateHubStates.
        const states = [
          {
            id: "mark.json",
            driver: "claudeAgent",
            email: "mark1@example.com",
            priority: 1000,
            disabled: false,
            unavailable: false,
            windows: [],
          },
        ] as const;
        const badge = (url: string) =>
          routing
            .annotateHubStates(SRC_B, states, url)
            .pipe(Effect.map((rows) => rows[0]?.keptForFable));
        expect(yield* badge("http://127.0.0.1:8319/management.html")).toBe(true);
        expect(yield* badge("http://localhost:8319")).toBeUndefined();
        const movePatches = retargetPatches.slice(patchesBeforeLocalMove);
        expect(
          movePatches.map((entry) => [
            entry.id,
            entry.endpoint,
            entry.updates.get("mark.json")?.keptForFable,
          ]),
        ).toEqual([[SRC_B, "http://127.0.0.1:8319", true]]);

        // An offline hub's pending cleanup must not lend its badge to a replacement with the same login.
        localOnline = false;
        const remote = "https://remote-hub.example.com";
        const beforeRemote = retargetPatches.length;
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: {
            [SRC_B]: {
              kind: "cliproxy" as const,
              enabled: true,
              url: remote,
              managementKey: "test-key",
              label: "Hub B Remote",
            },
          },
        }));
        expect(yield* badge(remote)).toBeUndefined();
        yield* routing.runFullPass();
        expect(yield* badge(remote)).toBeUndefined();
        expect(JSON.parse(NodeFS.readFileSync(mark8319Path, "utf8")).excluded_models).toEqual([
          ...NOT_FABLE_EXCLUDED_MODELS,
        ]);
        localOnline = true;
        yield* routing.runFullPass();
        expect(retargetPatches).toHaveLength(beforeRemote);
        expect(JSON.parse(NodeFS.readFileSync(mark8319Path, "utf8")).excluded_models).toBeNull();
        expect(JSON.parse(NodeFS.readFileSync(ownersPath, "utf8")).hubs["8319"]).toBeUndefined();

        // 6. Second pass on an already-released disabled source makes ZERO hub calls.
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: {
            [SRC_DISABLED_DUP]: {
              kind: "cliproxy" as const,
              enabled: false,
              url: "http://localhost:8318",
              managementKey: "test-key",
              label: "Disabled dup",
            },
          },
        }));
        const callsBeforeDisabled = apiCalls;
        yield* routing.runFullPass();
        expect(apiCalls).toBe(callsBeforeDisabled);

        const first = {
          kind: "cliproxy" as const,
          enabled: true,
          url: "http://localhost:8318/first",
          managementKey: "test-key",
        };
        const second = { ...first, url: "http://127.0.0.1:8318/second" };
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: { [SRC_A]: first, [SRC_B]: second },
        }));
        const customPolicy = {
          enabled: true,
          tiers: { claude: ["mark*"], codex: [] },
          fableReserve: true,
          rules: { reserveAt: 70, claudeOutAt: 98, codexOutAt: 95, excludedModels: ["*sonnet*"] },
        };
        yield* routing.savePolicy(customPolicy);
        const models = (path: string) =>
          JSON.parse(NodeFS.readFileSync(path, "utf8")).excluded_models;
        expect(models(markPath)).toEqual(["*sonnet*"]);
        expect(models(mark8319Path)).toEqual(["*sonnet*"]);
        yield* Ref.update(settingsRef, (s) => ({ ...s, usageLimitSources: { [SRC_B]: second } }));
        yield* routing.runFullPass();
        expect(models(markPath)).toBeNull();
        expect(models(mark8319Path)).toEqual(["*sonnet*"]);
        yield* Ref.update(settingsRef, (s) => ({ ...s, usageLimitSources: { [SRC_B]: first } }));
        yield* routing.runFullPass();
        expect(models(mark8319Path)).toBeNull();
        expect(models(markPath)).toEqual(["*sonnet*"]);
        yield* Ref.update(settingsRef, (s) => ({
          ...s,
          usageLimitSources: { [SRC_A]: { ...first, url: "http://127.0.0.1:8318/first/" } },
        }));
        yield* routing.runFullPass();
        expect(models(markPath)).toEqual(["*sonnet*"]);
        yield* routing.savePolicy({ ...customPolicy, enabled: false });
        expect(models(markPath)).toBeNull();
        yield* Ref.update(settingsRef, (s) => ({ ...s, usageLimitSources: {} }));
        yield* routing.runFullPass();
        expect(models(markPath)).toBeNull();

        const sibling = { ...first, url: "http://127.0.0.1:8318/first/management.html" };
        for (const disable of [true, false]) {
          yield* Ref.update(settingsRef, (s) => ({
            ...s,
            mtalkHubRoutingPaused: false,
            usageLimitSources: { [SRC_A]: first },
          }));
          yield* routing.savePolicy(customPolicy);
          expect(models(markPath)).toEqual(["*sonnet*"]);
          const beforeSwap = patches.length;
          yield* Ref.update(settingsRef, (s) => ({
            ...s,
            usageLimitSources: {
              ...(disable ? { [SRC_A]: { ...first, enabled: false } } : {}),
              [SRC_B]: sibling,
            },
          }));
          const swapped = yield* routing.runNow({});
          expect(
            swapped.hubs
              .find((h) => h.sourceId === SRC_B)
              ?.accounts.find((a) => a.id === "mark.json")?.keptForFable,
          ).toBe(true);
          expect(patches).toHaveLength(beforeSwap);
          const owners = JSON.parse(NodeFS.readFileSync(ownersPath, "utf8"));
          expect(owners.hubs["8318"]).toMatchObject({
            sourceId: SRC_B,
            exclusions: [{ models: ["*sonnet*"] }],
          });
          expect(owners.additionalHubs).toBeUndefined();
          if (disable) {
            yield* routing.savePolicy({ ...customPolicy, fableReserve: false });
          } else {
            yield* Ref.update(settingsRef, (s) => ({ ...s, mtalkHubRoutingPaused: true }));
            yield* routing.runFullPass();
          }
          expect(models(markPath)).toBeNull();
        }

        const move = (config: typeof first & { managementKeyFile?: string }) =>
          Ref.update(settingsRef, (s) => ({
            ...s,
            mtalkHubRoutingPaused: false,
            usageLimitSources: { [SRC_A]: config },
          }));
        yield* move(first);
        yield* routing.savePolicy(customPolicy);
        yield* move(sibling);
        failNextListing = true;
        expect((yield* routing.runNow({})).hubs[0]?.lastError).toBeTruthy();
        expect(models(markPath)).toEqual(["*sonnet*"]);
        // Clearing the same file before handoff must not let old cleanup undo a new reservation.
        NodeFS.writeFileSync(markPath, JSON.stringify({ excluded_models: [] }));
        yield* routing.runFullPass();
        expect(models(markPath)).toEqual(["*sonnet*"]);

        // The old URL may return after the credential file has been reused elsewhere.
        const managementKeyFile = NodePath.join(tmpDir, "management-key");
        NodeFS.writeFileSync(managementKeyFile, "original-key", { mode: 0o600 });
        yield* move({ ...sibling, managementKey: "", managementKeyFile });
        yield* routing.runFullPass();
        localOnline = false;
        yield* Ref.update(settingsRef, (s) => ({ ...s, usageLimitSources: {} }));
        yield* routing.runFullPass();
        NodeFS.writeFileSync(managementKeyFile, "other-hub-key");
        localOnline = true;
        const beforeCleanup = apiCalls;
        yield* routing.runFullPass();
        expect(apiCalls).toBe(beforeCleanup);
        expect(models(markPath)).toEqual(["*sonnet*"]);
        NodeFS.writeFileSync(managementKeyFile, "original-key");
        yield* routing.runFullPass();
        expect(models(markPath)).toBeNull();
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    }),
);

it("reads and writes hub-routing.json with 409 conflict retry", async () => {
  let stored: { sha: string; content: string } | null = null;
  let putAttempts = 0;
  const fakeFetch: typeof fetch = (async (_input, init) => {
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (!stored) return new Response("not found", { status: 404 });
      return new Response(
        JSON.stringify({
          type: "file",
          sha: stored.sha,
          encoding: "base64",
          content: Buffer.from(stored.content, "utf8").toString("base64"),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    putAttempts += 1;
    if (putAttempts === 1) {
      stored = {
        sha: "sha-1",
        content: JSON.stringify({
          version: 1,
          enabled: true,
          tiers: { claude: [], codex: [] },
          fableReserve: true,
          savedAt: "2026-12-10T20:00:00.000Z",
        }),
      };
      return new Response("conflict", { status: 409 });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { content: string };
    stored = { sha: "sha-2", content: Buffer.from(body.content, "base64").toString("utf8") };
    return new Response(JSON.stringify({ content: { sha: "sha-2" } }), { status: 200 });
  }) as typeof fetch;

  const repo = { accessToken: "tok", owner: "markwai", repo: "mtalk-config" };
  const saved = await saveHubRoutingFile(
    repo,
    {
      version: 1,
      enabled: true,
      tiers: { claude: ["mark*"], codex: ["mark*"] },
      fableReserve: true,
      savedAt: "2026-12-10T19:59:00.000Z",
    },
    fakeFetch,
  );
  expect(putAttempts).toBe(2);
  expect(Date.parse(saved.savedAt)).toBeGreaterThan(Date.parse("2026-12-10T20:00:00.000Z"));
  const readBack = await readHubRoutingFile(repo, fakeFetch);
  expect(readBack).toEqual(saved);
});
