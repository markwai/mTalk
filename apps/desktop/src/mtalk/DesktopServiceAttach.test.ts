import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as HomeOwner from "../backend/DesktopHomeOwner.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import { tryAttach } from "./DesktopServiceAttach.ts";

afterEach(() => vi.restoreAllMocks());

const terminalServer: HomeOwner.HomeOwner = { pid: 123, port: 4773 };
const lanService: HomeOwner.HomeOwner = {
  pid: 124,
  port: 4773,
  serviceManaged: true,
  origin: "http://192.168.1.20:4773",
};

// No UserId means a kickstart attempt fails at once, so a free home falls back without waiting;
// a held lock must instead wait out the attach timeout.
const scenarios = [
  { name: "a Terminal server keeps the folder", owner: terminalServer, lock: true, frees: "none" },
  { name: "an SSH server is reclaimed", owner: terminalServer, lock: true, frees: "ssh" },
  { name: "a free folder falls back after a failed start", lock: false },
  { name: "a starting service is waited on, then Retry/Quit", lock: true, waits: true },
  { name: "quitting during the wait", lock: true, waits: true, quits: true },
  { name: "a service on a LAN address gets Retry/Quit", owner: lanService, lock: true },
] as const satisfies ReadonlyArray<{
  name: string;
  owner?: HomeOwner.HomeOwner;
  lock: boolean;
  frees?: "none" | "ssh";
  waits?: boolean;
  quits?: boolean;
}>;

const expected = {
  "a Terminal server keeps the folder": { result: "owned", dialogs: 0 },
  "an SSH server is reclaimed": { result: "skip", dialogs: 0 },
  "a free folder falls back after a failed start": { result: "skip", dialogs: 0 },
  "a starting service is waited on, then Retry/Quit": { result: "unavailable", dialogs: 1 },
  "quitting during the wait": { result: "unavailable", dialogs: 0 },
  "a service on a LAN address gets Retry/Quit": { result: "unavailable", dialogs: 1 },
} as const;

it.layer(NodeServices.layer)("DesktopServiceAttach.tryAttach", (it) => {
  it.effect.each(scenarios)("$name", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "mtalk-service-attach-" });
      const agents = path.join(home, "Library", "LaunchAgents");
      yield* fs.makeDirectory(agents, { recursive: true });
      yield* fs.writeFileString(
        path.join(agents, "com.markwai.mtalk.service.plist"),
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>EnvironmentVariables</key><dict><key>T3CODE_HOME</key><string>${home}</string></dict></dict></plist>`,
      );

      const quitting = yield* Ref.make(false);
      const polling = yield* Deferred.make<void>();
      let owner: HomeOwner.HomeOwner | undefined = "owner" in scenario ? scenario.owner : undefined;
      let lockHeld: boolean = scenario.lock;
      let dialogs = 0;
      const reclaim = vi.spyOn(HomeOwner, "reclaimHomeFromSshServer").mockImplementation(() =>
        Effect.sync(() => {
          if (!("frees" in scenario) || scenario.frees !== "ssh") return false;
          owner = undefined;
          lockHeld = false;
          return true;
        }),
      );
      const release = vi
        .spyOn(HomeOwner, "awaitHomeOwnershipRelease")
        .mockImplementation(() => Effect.succeed(false));
      vi.spyOn(HomeOwner, "readLiveHomeOwner").mockImplementation(() =>
        Deferred.succeed(polling, undefined).pipe(Effect.as(Option.fromUndefinedOr(owner))),
      );
      vi.spyOn(HomeOwner, "isHomeOwnershipLocked").mockImplementation(() =>
        Effect.sync(() => lockHeld),
      );

      const run = tryAttach().pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          platform: "darwin",
          isDevelopment: false,
          homeDirectory: home,
          baseDir: home,
          stateDir: path.join(home, "userdata"),
          path,
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Effect.provideService(DesktopState.DesktopState, {
          quitting,
        } as DesktopState.DesktopState["Service"]),
        Effect.provideService(HostProcess.UserId, undefined),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unexpected HTTP call")),
        ),
        Effect.provideService(DesktopWindow.DesktopWindow, {
          showConnectingSplash: Effect.void,
        } as DesktopWindow.DesktopWindow["Service"]),
        Effect.provideService(ElectronDialog.ElectronDialog, {
          showMessageBox: () =>
            Effect.sync(() => {
              dialogs++;
              return { response: 1, checkboxChecked: false };
            }),
        } as unknown as ElectronDialog.ElectronDialog["Service"]),
        Effect.provideService(ElectronApp.ElectronApp, {
          quit: Effect.void,
        } as ElectronApp.ElectronApp["Service"]),
      );

      const fiber = yield* Effect.forkChild(run);
      if ("waits" in scenario) {
        yield* Deferred.await(polling);
        if ("quits" in scenario) yield* Ref.set(quitting, true);
        yield* TestClock.adjust("36 seconds");
      }
      const result = yield* Fiber.join(fiber);

      assert.deepStrictEqual({ result, dialogs }, expected[scenario.name]);
      if ("frees" in scenario) {
        assert.strictEqual(reclaim.mock.calls.length, 1);
        assert.strictEqual(release.mock.calls.length, scenario.frees === "none" ? 1 : 0);
      }
    }),
  );
});
