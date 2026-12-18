// oxlint-disable-next-line effecttsgo/node-builtin-import -- Mocks lsappinfo preflight and swap spawn checks.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes SHA-256 fixtures for download verification tests.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Mocks local build metadata reads without touching an installed app.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Constructs synthetic log paths in unit tests.
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestClock from "effect/testing/TestClock";
import * as VeloUpdateService from "./VeloUpdateService.ts";
import { decideVeloUpdate } from "./updateCommand.ts";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  readFileSync: vi.fn(),
  existsSync: vi.fn(),
  statSync: vi.fn(),
  accessSync: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

function mockDesktopSession(stdout: string) {
  vi.mocked(NodeChildProcess.execFile).mockImplementation(((
    _file: unknown,
    _args: unknown,
    _opts: unknown,
    callback: unknown,
  ) => {
    const cb = typeof _opts === "function" ? _opts : callback;
    if (typeof cb === "function") cb(null, stdout, "");
    return {} as NodeChildProcess.ChildProcess;
  }) as typeof NodeChildProcess.execFile);
}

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
    expect(VeloUpdateService.readAboutBuildInfo()).toMatchObject({ commit: null, builtAt: null });
    Object.defineProperty(process, "resourcesPath", {
      configurable: true,
      value: "/example/Velo.app/Contents/Resources",
    });
    expect(VeloUpdateService.readAboutBuildInfo()).toMatchObject({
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
                name: "Velo-macos-arm64.tar.gz",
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
      expect(VeloUpdateService.readBundledBuildInfo()).toMatchObject({
        ...installed,
        releaseRepo: "markwai/mTalk",
      });
      expect(VeloUpdateService.readAboutBuildInfo()).toEqual({ commit: null, builtAt: null });
      const status = yield* Effect.gen(function* () {
        return yield* (yield* VeloUpdateService.VeloUpdateService).check();
      }).pipe(Effect.provide(VeloUpdateService.layer));
      expect(status.current.releaseTag).toBe(installed.releaseTag);
      expect(status.updateAvailable).toBe(false);
      expect(_fetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/markwai/mTalk/releases/latest",
        expect.anything(),
      );
      yield* Effect.gen(function* () {
        return yield* (yield* VeloUpdateService.VeloUpdateService).check(installed.releaseTag);
      }).pipe(Effect.provide(VeloUpdateService.layer));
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
  const result = decideVeloUpdate({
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
                  name: "Velo-macos-arm64.tar.gz",
                  browser_download_url: "https://example.test/app.tar.gz",
                },
                { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
              ],
            }),
            { status: 200 },
          ),
      );
      const result = yield* Effect.gen(function* () {
        const updater = yield* VeloUpdateService.VeloUpdateService;
        // Simulate the bundle on disk being replaced while this process keeps running.
        vi.mocked(NodeFS.readFileSync).mockReturnValue(
          JSON.stringify({ releaseTag: "fleet-new", commit: "222222", arch: "arm64" }),
        );
        return yield* updater.check();
      }).pipe(Effect.provide(VeloUpdateService.layer));
      expect(_fetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/markwai/mTalk/releases/latest",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(result.current.releaseTag).toBe("fleet-old");
      expect(result.updateAvailable).toBe(true);
    }),
);

it.effect("does not advertise or auto-apply an older fleet release over a newer local build", () =>
  Effect.gen(function* () {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.accessSync).mockImplementation(() => undefined);
    vi.mocked(NodeFS.readFileSync).mockReturnValue(
      JSON.stringify({
        releaseTag: "local-269a5dc45d",
        commit: "269a5dc45d",
        builtAt: "2026-12-13T07:10:44.855Z",
        arch: "arm64",
      }),
    );
    mockDesktopSession("pid = 652 !cgsConnection");
    using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("darwin");
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            tag_name: "fleet-20261212-223430",
            published_at: "2026-12-12T22:36:12Z",
            assets: [
              {
                name: "Velo-macos-arm64.tar.gz",
                browser_download_url: "https://example.test/app.tar.gz",
              },
              { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
            ],
          }),
          { status: 200 },
        ),
    );
    const spawnMock = vi.mocked(NodeChildProcess.spawn);
    spawnMock.mockReset();

    yield* Effect.gen(function* () {
      const updater = yield* VeloUpdateService.VeloUpdateService;
      const olderCheck = yield* updater.check();
      expect(olderCheck.updateAvailable).toBe(false);

      const err = yield* updater.apply({}).pipe(Effect.flip);
      expect(err.message).toContain("older than the installed build");
      expect(spawnMock).not.toHaveBeenCalled();

      // Malformed published_at still falls back to the fleet-* tag timestamp.
      _fetch.mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              tag_name: "fleet-20261212-223430",
              published_at: "not-a-date",
              assets: [
                {
                  name: "Velo-macos-arm64.tar.gz",
                  browser_download_url: "https://example.test/app.tar.gz",
                },
                { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
              ],
            }),
            { status: 200 },
          ),
      );
      expect((yield* updater.check()).updateAvailable).toBe(false);

      // A newer fleet release published after the local build IS offered.
      _fetch.mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              tag_name: "fleet-20261213-080000",
              published_at: "2026-12-13T08:01:00Z",
              assets: [
                {
                  name: "Velo-macos-arm64.tar.gz",
                  browser_download_url: "https://example.test/app.tar.gz",
                },
                { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
              ],
            }),
            { status: 200 },
          ),
      );
      const newerCheck = yield* updater.check();
      expect(newerCheck.updateAvailable).toBe(true);
    }).pipe(Effect.provide(VeloUpdateService.layer));
  }),
);

it.effect("refuses apply synchronously when no macOS desktop session is visible", () =>
  Effect.gen(function* () {
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    vi.mocked(NodeFS.accessSync).mockImplementation(() => undefined);
    vi.mocked(NodeFS.readFileSync).mockReturnValue(
      JSON.stringify({ releaseTag: "fleet-old", arch: "arm64" }),
    );
    mockDesktopSession("");
    using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("darwin");
    using _fetch = vi.spyOn(globalThis, "fetch");
    const err = yield* Effect.gen(function* () {
      const updater = yield* VeloUpdateService.VeloUpdateService;
      return yield* updater.apply({ tag: "fleet-new" }).pipe(Effect.flip);
    }).pipe(Effect.provide(VeloUpdateService.layer));
    expect(err.message).toContain("desktop session");
    expect(_fetch).not.toHaveBeenCalled();
  }),
);

it.effect(
  "rejects concurrent applies, aborts interrupted downloads without spawning, and expires the post-handoff lock",
  () =>
    Effect.gen(function* () {
      const realFs = yield* Effect.promise(() =>
        vi.importActual<typeof import("node:fs")>("node:fs"),
      );
      const isolatedHome = realFs.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "mtalk-update-home-test-"),
      );
      vi.stubEnv("MTALK_HOME", isolatedHome);

      const createdTmpDirs: Array<string> = [];
      const cancelledCleanup = Promise.withResolvers<void>();
      using _mkdtemp = vi.spyOn(NodeFS, "mkdtempSync").mockImplementation((prefix) => {
        const dir = realFs.mkdtempSync(prefix);
        createdTmpDirs.push(dir);
        return dir;
      });
      using _rmSync = vi.spyOn(NodeFS, "rmSync").mockImplementation((target, opts) => {
        realFs.rmSync(target, opts);
        if (createdTmpDirs[0] && String(target) === createdTmpDirs[0]) {
          cancelledCleanup.resolve();
        }
      });
      const spawnMock = vi.mocked(NodeChildProcess.spawn);
      spawnMock.mockReset();
      spawnMock.mockReturnValue({
        once: vi.fn(),
        unref: vi.fn(),
      } as unknown as NodeChildProcess.ChildProcess);

      yield* Effect.gen(function* () {
        vi.mocked(NodeFS.existsSync).mockImplementation((p) => !String(p).endsWith(".sqlite"));
        vi.mocked(NodeFS.accessSync).mockImplementation(() => undefined);
        vi.mocked(NodeFS.readFileSync).mockReturnValue(
          JSON.stringify({ releaseTag: "fleet-old", arch: "arm64" }),
        );
        mockDesktopSession("pid = 652 !cgsConnection");
        vi.mocked(NodeChildProcess.execFileSync).mockReturnValue(Buffer.alloc(0));
        using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("darwin");

        const archiveBytes = Buffer.from("fake-tar-gz");
        const archiveSha = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
        const releaseJson = JSON.stringify({
          tag_name: "fleet-new",
          assets: [
            {
              name: "Velo-macos-arm64.tar.gz",
              browser_download_url: "https://example.test/app.tar.gz",
            },
            { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
          ],
        });
        const checksumsText = `${archiveSha}  Velo-macos-arm64.tar.gz\n`;

        const downloadGate = Promise.withResolvers<Response>();
        let downloadSignal: AbortSignal | undefined;
        using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
          const href = String(url);
          if (href.includes("/releases/")) {
            return Promise.resolve(new Response(releaseJson, { status: 200 }));
          }
          if (href.endsWith("/SHA256SUMS")) {
            return Promise.resolve(new Response(checksumsText, { status: 200 }));
          }
          downloadSignal = init?.signal ?? undefined;
          return downloadGate.promise;
        });

        yield* Effect.gen(function* () {
          const updater = yield* VeloUpdateService.VeloUpdateService;
          const firstFiber = yield* Effect.forkChild(updater.apply({ tag: "fleet-new" }));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          // Concurrent call while first download is in flight must be rejected.
          const concurrentErr = yield* updater.apply({ tag: "fleet-other" }).pipe(Effect.flip);
          expect(concurrentErr.message).toContain("already in progress");

          // Interrupt the first apply mid-download: its fetch signal must abort, clean up tmpDir, and NEVER spawn.
          yield* Fiber.interrupt(firstFiber);
          expect(downloadSignal?.aborted).toBe(true);
          downloadGate.resolve(new Response(archiveBytes, { status: 200 }));
          yield* Effect.promise(() => cancelledCleanup.promise);
          expect(spawnMock).not.toHaveBeenCalled();
          expect(createdTmpDirs.length).toBe(1);
          expect(realFs.existsSync(createdTmpDirs[0]!)).toBe(false);

          // Retry after interruption succeeds and retains the post-handoff lock until expiry.
          _fetch.mockImplementation((url) => {
            const href = String(url);
            if (href.includes("/releases/")) {
              return Promise.resolve(new Response(releaseJson, { status: 200 }));
            }
            if (href.endsWith("/SHA256SUMS")) {
              return Promise.resolve(new Response(checksumsText, { status: 200 }));
            }
            return Promise.resolve(new Response(archiveBytes, { status: 200 }));
          });
          const retryResult = yield* updater.apply({ tag: "fleet-new" });
          expect(retryResult.started).toBe(true);
          expect(spawnMock).toHaveBeenCalledTimes(1);

          // Immediately after handoff, another apply is still blocked by the safety lock.
          const postHandoffErr = yield* updater.apply({ tag: "fleet-next" }).pipe(Effect.flip);
          expect(postHandoffErr.message).toContain("already in progress");

          // After the 2-minute safety window, a new apply is allowed again.
          yield* TestClock.adjust("2 minutes");
          const afterExpiry = yield* updater.apply({ tag: "fleet-next" });
          expect(afterExpiry.started).toBe(true);
          expect(spawnMock).toHaveBeenCalledTimes(2);
        }).pipe(Effect.provide(VeloUpdateService.layer));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            vi.unstubAllEnvs();
            for (const dir of createdTmpDirs) {
              realFs.rmSync(dir, { recursive: true, force: true });
            }
            realFs.rmSync(isolatedHome, { recursive: true, force: true });
          }),
        ),
      );
    }),
);

it("reads, redacts home paths with boundary safety, and bounds line and 16 KiB byte caps", () => {
  const home = NodeOS.homedir();
  const logPath = NodePath.join(home, ".velo", "userdata", "logs", "velo-update.log");
  const buildInfo = {
    releaseTag: "fleet-new",
    commit: "abcdef",
    builtAt: null,
    releaseRepo: "markwai/mTalk",
    arch: "arm64",
    platform: "darwin",
    canSelfUpdate: true,
  };
  expect(VeloUpdateService.redactHomePath("/Users/mark/a /Users/markwai/b", "/Users/mark/")).toBe(
    "~/a /Users/markwai/b",
  );

  vi.mocked(NodeFS.statSync).mockImplementationOnce(() => {
    throw new Error("ENOENT");
  });
  expect(VeloUpdateService.readSwapLogSnapshot(logPath, buildInfo)).toEqual({
    current: buildInfo,
    logPath: "~/.velo/userdata/logs/velo-update.log",
    exists: false,
    truncated: false,
    content: "",
    updatedAt: null,
  });

  const mtime = DateTime.toDateUtc(DateTime.makeUnsafe("2026-12-10T20:00:00.000Z"));
  vi.mocked(NodeFS.statSync).mockReturnValueOnce({ mtime, size: 1024 } as NodeFS.Stats);
  const lines = Array.from({ length: 200 }, (_, i) => `[line ${i + 1}] path=${home}/secret`);
  vi.mocked(NodeFS.readFileSync).mockReturnValueOnce(`${lines.join("\n")}\n`);
  const snapshot = VeloUpdateService.readSwapLogSnapshot(logPath, buildInfo);
  expect(snapshot.exists).toBe(true);
  expect(snapshot.truncated).toBe(true);
  expect(snapshot.updatedAt).toBe(mtime.toISOString());
  expect(snapshot.logPath).toBe("~/.velo/userdata/logs/velo-update.log");
  expect(snapshot.content).not.toContain(home);
  expect(snapshot.content).toContain("~/secret");
  expect(snapshot.content.split("\n")).toHaveLength(150);
  expect(snapshot.content).toContain("[line 200]");

  // <= 150 lines that exceed the 16 KiB wire budget must still be truncated under 16 KiB.
  const wideLines = Array.from({ length: 40 }, (_, i) => `row-${i}-${"x".repeat(600)}`);
  vi.mocked(NodeFS.statSync).mockReturnValueOnce({ mtime, size: 25_000 } as NodeFS.Stats);
  vi.mocked(NodeFS.readFileSync).mockReturnValueOnce(`${wideLines.join("\n")}\n`);
  const byteCapped = VeloUpdateService.readSwapLogSnapshot(logPath, buildInfo);
  expect(byteCapped.truncated).toBe(true);
  expect(Buffer.byteLength(byteCapped.content, "utf8")).toBeLessThanOrEqual(16 * 1024);
  expect(byteCapped.content).toContain("row-39-");

  // A single multi-byte UTF-8 line larger than 16 KiB must stay within 16 KiB without replacement chars.
  const hugeLine = `${"界".repeat(6_000)}TAIL_MARKER`;
  vi.mocked(NodeFS.statSync).mockReturnValueOnce({ mtime, size: 20_100 } as NodeFS.Stats);
  vi.mocked(NodeFS.readFileSync).mockReturnValueOnce(hugeLine);
  const singleLineCapped = VeloUpdateService.readSwapLogSnapshot(logPath, buildInfo);
  expect(singleLineCapped.truncated).toBe(true);
  expect(Buffer.byteLength(singleLineCapped.content, "utf8")).toBeLessThanOrEqual(16 * 1024);
  expect(singleLineCapped.content).not.toContain("\uFFFD");
  expect(singleLineCapped.content).toContain("TAIL_MARKER");

  // Falls back to legacy mtalk-update.log when velo-update.log has not been created yet.
  const legacyLogPath = NodePath.join(home, ".velo", "userdata", "logs", "mtalk-update.log");
  vi.mocked(NodeFS.existsSync).mockImplementation((p) => String(p) === legacyLogPath);
  vi.mocked(NodeFS.statSync).mockReturnValueOnce({ mtime, size: 12 } as NodeFS.Stats);
  vi.mocked(NodeFS.readFileSync).mockReturnValueOnce("legacy-entry\n");
  const legacySnapshot = VeloUpdateService.readSwapLogSnapshot(logPath, buildInfo);
  expect(legacySnapshot.exists).toBe(true);
  expect(legacySnapshot.logPath).toBe("~/.velo/userdata/logs/mtalk-update.log");
  expect(legacySnapshot.content).toBe("legacy-entry");
});

it("trims oversized durable swap logs on a line boundary and reads large files from their tail", async () => {
  const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(NodeFS.existsSync).mockImplementation((p) => realFs.existsSync(p));
  vi.mocked(NodeFS.statSync).mockImplementation(((p: NodeFS.PathLike) =>
    realFs.statSync(p)) as typeof NodeFS.statSync);
  vi.mocked(NodeFS.readFileSync).mockImplementation(((
    p: NodeFS.PathOrFileDescriptor,
    o?: BufferEncoding | NodeFS.ObjectEncodingOptions | null,
  ) => realFs.readFileSync(p, o as never)) as typeof NodeFS.readFileSync);

  const dir = realFs.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-log-trim-test-"));
  try {
    const file = NodePath.join(dir, "velo-update.log");
    const bigLines = Array.from(
      { length: 2000 },
      (_, i) => `entry-${String(i).padStart(4, "0")}-${"z".repeat(80)}`,
    );
    realFs.writeFileSync(file, `${bigLines.join("\n")}\n`, "utf8");
    expect(realFs.statSync(file).size).toBeGreaterThan(128 * 1024);

    // Bounded tail read handles files larger than 64 KiB without reading from offset 0.
    const preTrim = VeloUpdateService.readSwapLogSnapshot(file, {
      releaseTag: "fleet-new",
      commit: null,
      builtAt: null,
      releaseRepo: "markwai/mTalk",
      arch: "arm64",
      platform: "darwin",
      canSelfUpdate: true,
    });
    expect(preTrim.exists).toBe(true);
    expect(preTrim.truncated).toBe(true);
    expect(Buffer.byteLength(preTrim.content, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(preTrim.content).toContain("entry-1999-");

    // prepareSwapLogPath trims >128 KiB down to <=64 KiB starting cleanly on a full line.
    const resolved = VeloUpdateService.prepareSwapLogPath(file);
    expect(resolved).toBe(file);
    const trimmed = realFs.readFileSync(file, "utf8");
    expect(Buffer.byteLength(trimmed, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(trimmed.startsWith("entry-")).toBe(true);
    expect(trimmed).toContain("entry-1999-");
  } finally {
    vi.mocked(NodeFS.existsSync).mockReset();
    vi.mocked(NodeFS.statSync).mockReset();
    vi.mocked(NodeFS.readFileSync).mockReset();
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

it.effect("rejects app-code overlay apply when SHA256SUMS omits velo-release-manifest.json", () =>
  Effect.gen(function* () {
    const realFs = yield* Effect.promise(() =>
      vi.importActual<typeof import("node:fs")>("node:fs"),
    );
    const tmpDir = realFs.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-manifest-sha-"));
    try {
      vi.mocked(NodeFS.existsSync).mockImplementation((p) => {
        const s = String(p);
        if (s.endsWith(".sqlite") || s.endsWith(".plist") || s.endsWith("trial.json")) return false;
        return true;
      });
      vi.mocked(NodeFS.accessSync).mockImplementation(() => undefined);
      vi.mocked(NodeFS.readFileSync).mockReturnValue(
        JSON.stringify({
          releaseTag: "fleet-20261216-010000",
          commit: "1111111",
          builtAt: "2026-12-16T01:00:00.000Z",
          arch: "arm64",
          shellCompatHash: "compat-hash-1",
          nativeRuntimeHash: "native-hash-1",
          shellBuildId: "abcdef0123456789",
        }),
      );
      using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("darwin");

      const manifestJson = JSON.stringify({
        schemaVersion: 1,
        releaseTag: "fleet-20261216-020000",
        commit: "2222222",
        builtAt: "2026-12-16T02:00:00.000Z",
        arch: "arm64",
        platform: "darwin",
        shellCompatHash: "compat-hash-1",
        nativeRuntimeHash: "native-hash-1",
        appCode: {
          assetName: "Velo-appcode-arm64.tar.gz",
          sha256: "a".repeat(64),
          sizeBytes: 123,
          buildId: "build-2222",
        },
        fullApp: {
          assetName: "Velo-macos-arm64.tar.gz",
          sha256: "b".repeat(64),
          sizeBytes: 456,
        },
      });
      const releaseJson = JSON.stringify({
        tag_name: "fleet-20261216-020000",
        assets: [
          {
            name: "Velo-macos-arm64.tar.gz",
            browser_download_url: "https://example.test/full.tar.gz",
          },
          {
            name: "Velo-appcode-arm64.tar.gz",
            browser_download_url: "https://example.test/appcode.tar.gz",
          },
          {
            name: "velo-release-manifest.json",
            browser_download_url: "https://example.test/velo-release-manifest.json",
          },
          { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
        ],
      });
      // Deliberately omit `velo-release-manifest.json` from SHA256SUMS.
      const checksumsText = `${"a".repeat(64)}  Velo-appcode-arm64.tar.gz\n`;

      using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
        const href = String(url);
        if (href.includes("/releases/")) {
          return Promise.resolve(new Response(releaseJson, { status: 200 }));
        }
        if (href.endsWith("/velo-release-manifest.json")) {
          return Promise.resolve(new Response(manifestJson, { status: 200 }));
        }
        if (href.endsWith("/SHA256SUMS")) {
          return Promise.resolve(new Response(checksumsText, { status: 200 }));
        }
        return Promise.resolve(new Response("unexpected", { status: 500 }));
      });

      const err = yield* Effect.gen(function* () {
        const updater = yield* VeloUpdateService.VeloUpdateService;
        return yield* updater.apply({ tag: "fleet-20261216-020000" }).pipe(Effect.flip);
      }).pipe(Effect.provide(VeloUpdateService.layer));

      expect(err.message).toContain("SHA256SUMS did not list velo-release-manifest.json");
    } finally {
      vi.mocked(NodeFS.existsSync).mockReset();
      vi.mocked(NodeFS.accessSync).mockReset();
      vi.mocked(NodeFS.readFileSync).mockReset();
      realFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }),
);
