import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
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
      const authState = {
        mark: { priority: 50, cooldowns: [] as unknown[] },
        dev: { priority: 100, cooldowns: [] as unknown[] },
        custom: { priority: 90, cooldowns: [] as unknown[] },
      };

      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const futureReset = new Date(nowMs + 24 * 3_600_000).toISOString();
      const soonReset = new Date(nowMs + 2 * 3_600_000).toISOString();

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
                  email: "markw90@gmail.com",
                  source: "file",
                  path: markPath,
                  disabled: false,
                  priority: authState.mark.priority,
                  cooldowns: authState.mark.cooldowns,
                },
                {
                  id: "dev.json",
                  name: "dev.json",
                  auth_index: "idx-dev",
                  provider: "claude",
                  email: "dev1@hamming.ai",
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
                  email: "markstevenwai@gmail.com",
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
        },
      };

      try {
        const api = yield* makeCliproxyApi.pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provide(NodeCrypto.layerDigest),
        );
        const lock = yield* Semaphore.make(1);
        const snapshotsRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
        const routing = yield* makeHubRouting({
          api,
          lock,
          readManagementKey: (config) =>
            Effect.succeed(typeof config.managementKey === "string" ? config.managementKey : ""),
          getSnapshots: Ref.get(snapshotsRef),
          publishSourceSnapshot: () => Effect.void,
          changed: () => Effect.void,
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

        // Re-running with no changes emits zero additional PATCH writes.
        const beforeCount = patches.length;
        yield* routing.runFullPass();
        expect(patches.length).toBe(beforeCount);

        // Quick unkeep releases mark.json when dev.json enters a long general cooldown.
        authState.dev.cooldowns = [
          {
            model_key: "claude-opus-5-5",
            retry_at: new Date(nowMs + 2 * 3_600_000).toISOString(),
          },
        ];
        const released = yield* routing.runQuickUnkeep("http://127.0.0.1:8318");
        expect(released).toBe(true);
        expect(JSON.parse(NodeFS.readFileSync(markPath, "utf8")).excluded_models).toBeNull();
        // Custom exclusion is still untouched.
        expect(JSON.parse(NodeFS.readFileSync(customPath, "utf8")).excluded_models).toEqual([
          "*opus*",
        ]);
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
