// @effect-diagnostics-next-line nodeBuiltinImport:off -- Mocks lsappinfo preflight checks.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Mocks local build metadata reads without touching an installed app.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Constructs synthetic log paths in unit tests.
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as MtalkUpdateService from "./MtalkUpdateService.ts";
import { decideMtalkUpdate } from "./updateCommand.ts";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  readFileSync: vi.fn(),
  existsSync: vi.fn(),
  statSync: vi.fn(),
  accessSync: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
}));

it("reports source runs as dev even with an installed app, and reads the running bundle's stamp", () => {
  const installed = {
    commit: "abcdef123456",
    builtAt: "2026-12-05T12:00:00Z",
    githubClientId: "test-client",
  };
  vi.mocked(NodeFS.readFileSync).mockReturnValue(JSON.stringify(installed));
  vi.mocked(NodeFS.existsSync).mockReturnValue(true);
  const prior = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  try {
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: undefined });
    expect(MtalkUpdateService.readAboutBuildInfo()).toMatchObject({ commit: null, builtAt: null });
    Object.defineProperty(process, "resourcesPath", {
      configurable: true,
      value: "/example/mTalk.app/Contents/Resources",
    });
    expect(MtalkUpdateService.readAboutBuildInfo()).toMatchObject({
      commit: installed.commit,
      builtAt: installed.builtAt,
    });
  } finally {
    if (prior) Object.defineProperty(process, "resourcesPath", prior);
    else Reflect.deleteProperty(process, "resourcesPath");
  }
});

it.effect("keeps the installed release's update status on a source server", () =>
  Effect.gen(function* () {
    const installed = {
      releaseTag: "v1.2.3",
      commit: "abcdef123456",
      builtAt: "2026-12-05T12:00:00Z",
      arch: "arm64",
    };
    vi.mocked(NodeFS.readFileSync).mockReturnValue(
      JSON.stringify({ ...installed, releaseRepo: "pingdotgg/t3code" }),
    );
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("darwin");
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            tag_name: installed.releaseTag,
            assets: [
              {
                name: "mTalk-darwin-arm64.tar.gz",
                browser_download_url: "https://example.test/app.tar.gz",
              },
              { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
            ],
          }),
          { status: 200 },
        ),
    );
    const prior = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    try {
      Object.defineProperty(process, "resourcesPath", { configurable: true, value: undefined });
      expect(MtalkUpdateService.readBundledBuildInfo()).toMatchObject({
        ...installed,
        releaseRepo: "markwai/mTalk",
      });
      expect(MtalkUpdateService.readAboutBuildInfo()).toEqual({ commit: null, builtAt: null });
      const status = yield* Effect.gen(function* () {
        return yield* (yield* MtalkUpdateService.MtalkUpdateService).check();
      }).pipe(Effect.provide(MtalkUpdateService.layer));
      expect(status.current.releaseTag).toBe(installed.releaseTag);
      expect(status.updateAvailable).toBe(false);
      expect(_fetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/markwai/mTalk/releases/latest",
        expect.anything(),
      );
      yield* Effect.gen(function* () {
        return yield* (yield* MtalkUpdateService.MtalkUpdateService).check(installed.releaseTag);
      }).pipe(Effect.provide(MtalkUpdateService.layer));
      expect(_fetch).toHaveBeenLastCalledWith(
        `https://api.github.com/repos/markwai/mTalk/releases/tags/${installed.releaseTag}`,
        expect.anything(),
      );
    } finally {
      if (prior) Object.defineProperty(process, "resourcesPath", prior);
      else Reflect.deleteProperty(process, "resourcesPath");
    }
  }),
);

it.each([
  {
    name: "without an Applications install",
    current: { canSelfUpdate: false },
    kind: "refuse",
    message: "only runs on a Mac",
  },
  {
    name: "release older than a local build",
    current: { releaseTag: "local-8dea21eca8", builtAt: "2026-12-09T06:43:00Z" },
    targetTag: "fleet-20261209-040911",
    targetPublishedAt: "2026-12-09T04:10:49Z",
    kind: "refuse",
    message: "--allow-downgrade",
  },
  {
    name: "already current without a TTY",
    targetTag: "fleet-20261209-072136",
    interactive: false,
    kind: "current",
  },
  {
    name: "older fleet build",
    targetTag: "fleet-20261208-235959",
    kind: "refuse",
    message: "--allow-downgrade",
  },
  {
    name: "allowed downgrade",
    targetTag: "fleet-20261208-235959",
    allowDowngrade: true,
    kind: "confirm",
  },
  {
    name: "published date fallback",
    targetTag: "other-tag",
    currentPublishedAt: "2026-12-09T12:00:00Z",
    targetPublishedAt: "2026-12-08T12:00:00Z",
    kind: "refuse",
    message: "--allow-downgrade",
  },
  { name: "noninteractive install", interactive: false, kind: "refuse", message: "--yes" },
  { name: "explicit noninteractive install", interactive: false, assumeYes: true, kind: "apply" },
  { name: "interactive install", kind: "confirm" },
])("guards the app update: $name", ({ current, name: _name, kind, message, ...overrides }) => {
  const result = decideMtalkUpdate({
    current: {
      releaseTag: "fleet-20261209-072136",
      commit: "abcdef",
      builtAt: null,
      releaseRepo: "markwai/mTalk",
      arch: "arm64",
      platform: "darwin",
      canSelfUpdate: true,
      ...current,
    },
    targetTag: "fleet-20261210-010000",
    allowDowngrade: false,
    assumeYes: false,
    interactive: true,
    ...overrides,
  });
  expect(result.kind).toBe(kind);
  if (message) expect(result).toMatchObject({ message: expect.stringContaining(message) });
});

it.effect(
  "caches the booted releaseTag so an on-disk swap never fools an un-restarted server",
  () =>
    Effect.gen(function* () {
      vi.mocked(NodeFS.existsSync).mockReturnValue(true);
      vi.mocked(NodeFS.accessSync).mockImplementation(() => undefined);
      vi.mocked(NodeFS.readFileSync).mockReturnValueOnce(
        JSON.stringify({ releaseTag: "fleet-old", commit: "111111", arch: "arm64" }),
      );
      using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("darwin");
      using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              tag_name: "fleet-new",
              assets: [
                {
                  name: "mTalk-darwin-arm64.tar.gz",
                  browser_download_url: "https://example.test/app.tar.gz",
                },
                { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
              ],
            }),
            { status: 200 },
          ),
      );
      const result = yield* Effect.gen(function* () {
        const updater = yield* MtalkUpdateService.MtalkUpdateService;
        // Simulate the bundle on disk being replaced while this process keeps running.
        vi.mocked(NodeFS.readFileSync).mockReturnValue(
          JSON.stringify({ releaseTag: "fleet-new", commit: "222222", arch: "arm64" }),
        );
        return yield* updater.check();
      }).pipe(Effect.provide(MtalkUpdateService.layer));
      expect(result.current.releaseTag).toBe("fleet-old");
      expect(result.updateAvailable).toBe(true);
    }),
);

it.effect("refuses apply synchronously when no macOS desktop session is visible", () =>
  Effect.gen(function* () {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.accessSync).mockImplementation(() => undefined);
    vi.mocked(NodeFS.readFileSync).mockReturnValue(
      JSON.stringify({ releaseTag: "fleet-old", arch: "arm64" }),
    );
    vi.mocked(NodeChildProcess.execFileSync).mockReturnValue("");
    using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("darwin");
    using _fetch = vi.spyOn(globalThis, "fetch");
    const err = yield* Effect.gen(function* () {
      const updater = yield* MtalkUpdateService.MtalkUpdateService;
      return yield* updater.apply({ tag: "fleet-new" }).pipe(Effect.flip);
    }).pipe(Effect.provide(MtalkUpdateService.layer));
    expect(err.message).toContain("desktop session");
    expect(_fetch).not.toHaveBeenCalled();
  }),
);

it.effect("rejects concurrent apply calls while an update is already in flight", () =>
  Effect.gen(function* () {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.accessSync).mockImplementation(() => undefined);
    vi.mocked(NodeFS.readFileSync).mockReturnValue(
      JSON.stringify({ releaseTag: "fleet-old", arch: "arm64" }),
    );
    vi.mocked(NodeChildProcess.execFileSync).mockReturnValue("pid = 652 !cgsConnection");
    using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("darwin");
    const gate = Promise.withResolvers<Response>();
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => gate.promise);
    const { secondError, afterFailureError } = yield* Effect.gen(function* () {
      const updater = yield* MtalkUpdateService.MtalkUpdateService;
      const firstFiber = yield* Effect.forkChild(updater.apply({ tag: "fleet-new" }));
      yield* Effect.yieldNow;
      const secondError = yield* updater.apply({ tag: "fleet-other" }).pipe(Effect.flip);
      gate.reject(new Error("aborted"));
      yield* Fiber.await(firstFiber);
      // Lock must be released after a failed apply so retries can proceed.
      _fetch.mockRejectedValueOnce(new Error("retry-reached-fetch"));
      const afterFailureError = yield* updater.apply({ tag: "fleet-retry" }).pipe(Effect.flip);
      return { secondError, afterFailureError };
    }).pipe(Effect.provide(MtalkUpdateService.layer));
    expect(secondError.message).toContain("already in progress");
    expect(afterFailureError.message).toContain("retry-reached-fetch");
  }),
);

it("reads, redacts home paths, and bounds the durable swap log snapshot", () => {
  const home = NodeOS.homedir();
  const logPath = NodePath.join(home, ".mtalk", "userdata", "logs", "mtalk-update.log");
  const buildInfo = {
    releaseTag: "fleet-new",
    commit: "abcdef",
    builtAt: null,
    releaseRepo: "markwai/mTalk",
    arch: "arm64",
    platform: "darwin",
    canSelfUpdate: true,
  };
  vi.mocked(NodeFS.statSync).mockImplementationOnce(() => {
    throw new Error("ENOENT");
  });
  expect(MtalkUpdateService.readSwapLogSnapshot(logPath, buildInfo)).toEqual({
    current: buildInfo,
    logPath: "~/.mtalk/userdata/logs/mtalk-update.log",
    exists: false,
    truncated: false,
    content: "",
    updatedAt: null,
  });

  const mtime = DateTime.toDateUtc(DateTime.makeUnsafe("2026-12-10T20:00:00.000Z"));
  vi.mocked(NodeFS.statSync).mockReturnValueOnce({ mtime } as NodeFS.Stats);
  const lines = Array.from({ length: 200 }, (_, i) => `[line ${i + 1}] path=${home}/secret`);
  vi.mocked(NodeFS.readFileSync).mockReturnValueOnce(`${lines.join("\n")}\n`);
  const snapshot = MtalkUpdateService.readSwapLogSnapshot(logPath, buildInfo);
  expect(snapshot.exists).toBe(true);
  expect(snapshot.truncated).toBe(true);
  expect(snapshot.updatedAt).toBe(mtime.toISOString());
  expect(snapshot.logPath).toBe("~/.mtalk/userdata/logs/mtalk-update.log");
  expect(snapshot.content).not.toContain(home);
  expect(snapshot.content).toContain("~/secret");
  expect(snapshot.content.split("\n")).toHaveLength(150);
  expect(snapshot.content).toContain("[line 200]");
});
