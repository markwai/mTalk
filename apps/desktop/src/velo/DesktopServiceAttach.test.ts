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
import { afterEach, describe, vi } from "vite-plus/test";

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

interface Scenario {
  readonly name: string;
  readonly owner?: HomeOwner.HomeOwner;
  // "race": the lock is free at the first check and held by the service from then on.
  readonly lock: boolean | "race";
  readonly sshReclaims?: boolean;
  readonly releases?: boolean;
  readonly waits?: boolean;
  readonly quits?: boolean;
  // The launch agent's label; one set up before the rename keeps the former label.
  readonly label?: string;
  readonly expected: { readonly result: string; readonly dialogs: number };
}

// No UserId makes a kickstart attempt fail at once, so a row that is still pending after 1 s
// proves no kickstart was attempted.
const scenarios: ReadonlyArray<Scenario> = [
  {
    name: "a Terminal server keeps the folder",
    owner: terminalServer,
    lock: true,
    expected: { result: "owned", dialogs: 0 },
  },
  {
    name: "an SSH server is reclaimed",
    owner: terminalServer,
    lock: true,
    sshReclaims: true,
    expected: { result: "skip", dialogs: 0 },
  },
  {
    name: "a stopping Terminal server is waited out",
    owner: terminalServer,
    lock: true,
    releases: true,
    expected: { result: "skip", dialogs: 0 },
  },
  {
    name: "a free folder falls back after a failed start",
    lock: false,
    expected: { result: "skip", dialogs: 0 },
  },
  {
    name: "a starting service is waited on, then Retry/Quit",
    lock: true,
    waits: true,
    expected: { result: "unavailable", dialogs: 1 },
  },
  {
    name: "a service still under the former label is waited on, then Retry/Quit",
    label: "com.markwai.mtalk.service",
    lock: true,
    waits: true,
    expected: { result: "unavailable", dialogs: 1 },
  },
  {
    name: "a service that takes the lock before kickstart is not kicked",
    lock: "race",
    waits: true,
    expected: { result: "unavailable", dialogs: 1 },
  },
  {
    name: "quitting ends the wait",
    lock: true,
    waits: true,
    quits: true,
    expected: { result: "unavailable", dialogs: 0 },
  },
  {
    name: "a service on a LAN address gets Retry/Quit",
    owner: lanService,
    lock: true,
    expected: { result: "unavailable", dialogs: 1 },
  },
];

// installedForHome reads the launch agent plist with macOS's PlistBuddy.
describe.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
  "DesktopServiceAttach.tryAttach",
  () => {
    it.layer(NodeServices.layer)("routing", (it) => {
      it.effect.each(scenarios)("$name", (scenario) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "mtalk-service-attach-" });
          const agents = path.join(home, "Library", "LaunchAgents");
          yield* fs.makeDirectory(agents, { recursive: true });
          yield* fs.writeFileString(
            path.join(agents, `${scenario.label ?? "com.markwai.velo.service"}.plist`),
            `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>EnvironmentVariables</key><dict><key>T3CODE_HOME</key><string>${home}</string></dict></dict></plist>`,
          );

          const quitting = yield* Ref.make(false);
          const started = yield* Deferred.make<void>();
          let owner = scenario.owner;
          let lockChecks = 0;
          let lockFreed = false;
          let dialogs = 0;
          vi.spyOn(HomeOwner, "reclaimHomeFromSshServer").mockImplementation(() =>
            Effect.sync(() => {
              if (!scenario.sshReclaims) return false;
              owner = undefined;
              lockFreed = true;
              return true;
            }),
          );
          vi.spyOn(HomeOwner, "awaitHomeOwnershipRelease").mockImplementation(() =>
            Effect.sync(() => {
              if (!scenario.releases) return false;
              owner = undefined;
              lockFreed = true;
              return true;
            }),
          );
          vi.spyOn(HomeOwner, "readLiveHomeOwner").mockImplementation(() =>
            Deferred.succeed(started, undefined).pipe(Effect.as(Option.fromUndefinedOr(owner))),
          );
          vi.spyOn(HomeOwner, "isHomeOwnershipLocked").mockImplementation(() =>
            Effect.sync(() => {
              lockChecks++;
              if (lockFreed) return false;
              return scenario.lock === "race" ? lockChecks > 1 : scenario.lock;
            }),
          );

          const fiber = yield* tryAttach().pipe(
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
            Effect.forkChild,
          );

          if (scenario.waits) {
            yield* Deferred.await(started);
            yield* TestClock.adjust("1 second");
            assert.strictEqual(fiber.pollUnsafe(), undefined, "still waiting for the service");
            if (scenario.quits) {
              yield* Ref.set(quitting, true);
              yield* TestClock.adjust("1 second");
              assert.notStrictEqual(fiber.pollUnsafe(), undefined, "quitting ends the wait");
            } else {
              yield* TestClock.adjust("35 seconds");
            }
          }

          assert.deepStrictEqual({ result: yield* Fiber.join(fiber), dialogs }, scenario.expected);
        }),
      );
    });
  },
);
