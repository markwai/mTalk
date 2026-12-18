import { LEGACY_CLI_SHIM_MARKER } from "@t3tools/shared/legacyIdentity";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses only isolated temporary homes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Joins isolated temporary paths.
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as BootService from "../cloud/bootService.ts";
import * as ProcessRunner from "../processRunner.ts";

import { adoptApp, adoptAppFiles } from "./adoptApp.ts";
import { CLI_SHIM_MARKER, renderPosixCliShim } from "@t3tools/shared/cliShim";

const makeHome = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-adopt-test-"));
  const home = NodePath.join(root, "home", ".mtalk");
  const app = NodePath.join(root, "Applications", "Velo.app");
  const executable = NodePath.join(app, "Contents", "MacOS", "Velo");
  const entry = NodePath.join(
    app,
    "Contents",
    "Resources",
    "app.asar",
    "apps",
    "server",
    "dist",
    "bin.mjs",
  );
  NodeFS.mkdirSync(NodePath.dirname(entry), { recursive: true });
  NodeFS.mkdirSync(NodePath.dirname(executable), { recursive: true });
  NodeFS.writeFileSync(executable, "app", { mode: 0o755 });
  NodeFS.writeFileSync(entry, "entry");
  NodeFS.mkdirSync(NodePath.join(home, "bin"), { recursive: true });
  return { root, home, app, executable, entry, shim: NodePath.join(home, "bin", "mtalk") };
};

const runAdopt = (
  fixture: ReturnType<typeof makeHome>,
  service: BootService.BootService["Service"],
  baseDir = fixture.home,
  versionFails = false,
) =>
  adoptApp(baseDir).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(HostProcess.Platform, "darwin" as const),
        Layer.succeed(HostProcess.HomeDirectory, NodePath.dirname(fixture.home)),
        Layer.succeed(HostProcess.ExecutablePath, fixture.executable),
        Layer.succeed(HostProcess.Arguments, ["node", fixture.entry]),
        Layer.succeed(BootService.BootService, service),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.succeed({
              stdout: versionFails ? "" : "v0.0.1\n",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(versionFails ? 1 : 0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        }),
      ),
    ),
  );

const makeService = (install: BootService.BootService["Service"]["install"]) =>
  BootService.BootService.of({
    install,
    restart: Effect.succeed("skipped" as const),
    withStopped: (operation) => operation,
    uninstall: Effect.succeed(false),
    status: Effect.succeed({} as BootService.BootServiceStatus),
  });

const plistPath = (home: string) =>
  NodePath.join(home, "Library", "LaunchAgents", BootService.BOOT_SERVICE_PLIST_FILE);

const writePlist = (home: string, baseDir: string) => {
  NodeFS.mkdirSync(NodePath.dirname(plistPath(home)), { recursive: true });
  NodeFS.writeFileSync(plistPath(home), `<key>T3CODE_HOME</key>\n<string>${baseDir}</string>\n`);
};

it("rewrites only the marked CLI shim and converges on a second run", () => {
  const fixture = makeHome();
  try {
    const old = renderPosixCliShim({
      executable: "/old/Velo.app/Contents/MacOS/Velo",
      entry: "/old/entry",
      shimPath: fixture.shim,
      t3Home: fixture.home,
    });
    // A build from before the rename wrote the launcher under its former name and marker.
    NodeFS.writeFileSync(fixture.shim, old.replace(CLI_SHIM_MARKER, LEGACY_CLI_SHIM_MARKER), {
      mode: 0o755,
    });
    const input = {
      baseDir: fixture.home,
      appPath: fixture.app,
      executablePath: fixture.executable,
      entryPath: fixture.entry,
      version: "0.0.1",
      serviceInstalled: false,
    } as const;
    adoptAppFiles(input);
    const current = NodePath.join(NodePath.dirname(fixture.shim), "velo");
    // The former name keeps working, and the command also exists under its current name.
    for (const shimPath of [fixture.shim, current]) {
      expect(NodeFS.readFileSync(shimPath, "utf8")).toBe(
        renderPosixCliShim({
          executable: fixture.executable,
          entry: fixture.entry,
          shimPath,
          t3Home: fixture.home,
        }),
      );
    }
    const mtimes = [fixture.shim, current].map((shimPath) => NodeFS.statSync(shimPath).mtimeMs);
    adoptAppFiles(input);
    expect([fixture.shim, current].map((shimPath) => NodeFS.statSync(shimPath).mtimeMs)).toEqual(
      mtimes,
    );
  } finally {
    NodeFS.rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("leaves a foreign launcher untouched", () => {
  const fixture = makeHome();
  try {
    NodeFS.writeFileSync(fixture.shim, "#!/bin/sh\necho foreign\n", { mode: 0o755 });
    adoptAppFiles({
      baseDir: fixture.home,
      appPath: fixture.app,
      executablePath: fixture.executable,
      entryPath: fixture.entry,
      version: "0.0.1",
      serviceInstalled: false,
    });
    expect(NodeFS.readFileSync(fixture.shim, "utf8")).not.toContain(CLI_SHIM_MARKER);
    expect(NodeFS.existsSync(NodePath.join(NodePath.dirname(fixture.shim), "velo"))).toBe(false);
  } finally {
    NodeFS.rmSync(fixture.root, { recursive: true, force: true });
  }
});

it.effect("runs adoption through the deferred service install without a restart command", () =>
  Effect.gen(function* () {
    const fixture = makeHome();
    const calls: Array<{ readonly start?: boolean }> = [];
    try {
      writePlist(NodePath.dirname(fixture.home), fixture.home);
      const old = renderPosixCliShim({
        executable: "/old/Velo.app/Contents/MacOS/Velo",
        entry: "/old/entry",
        shimPath: fixture.shim,
        t3Home: fixture.home,
      });
      NodeFS.writeFileSync(fixture.shim, old, { mode: 0o755 });
      yield* runAdopt(
        fixture,
        makeService((options) => {
          calls.push(options ?? {});
          return Effect.succeed({} as BootService.BootServicePlan);
        }),
      );
      expect(calls).toEqual([{ start: false }]);
      expect(NodeFS.readFileSync(fixture.shim, "utf8")).toContain(fixture.executable);
    } finally {
      NodeFS.rmSync(fixture.root, { recursive: true, force: true });
    }
  }),
);

it.effect("validates the packaged app before touching the service or pointers", () =>
  Effect.gen(function* () {
    const fixture = makeHome();
    const calls: Array<{ readonly start?: boolean }> = [];
    try {
      writePlist(NodePath.dirname(fixture.home), fixture.home);
      const old = renderPosixCliShim({
        executable: "/old/Velo.app/Contents/MacOS/Velo",
        entry: "/old/entry",
        shimPath: fixture.shim,
        t3Home: fixture.home,
      });
      NodeFS.writeFileSync(fixture.shim, old, { mode: 0o755 });
      const result = yield* Effect.exit(
        runAdopt(
          fixture,
          makeService((options) => {
            calls.push(options ?? {});
            return Effect.succeed({} as BootService.BootServicePlan);
          }),
          fixture.home,
          true,
        ),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(calls).toEqual([]);
      expect(NodeFS.readFileSync(fixture.shim, "utf8")).toBe(old);
    } finally {
      NodeFS.rmSync(fixture.root, { recursive: true, force: true });
    }
  }),
);

it.effect("rewrites the CLI shim without installing a service when the plist is absent", () =>
  Effect.gen(function* () {
    const fixture = makeHome();
    try {
      const old = renderPosixCliShim({
        executable: "/old/Velo.app/Contents/MacOS/Velo",
        entry: "/old/entry",
        shimPath: fixture.shim,
        t3Home: fixture.home,
      });
      NodeFS.writeFileSync(fixture.shim, old, { mode: 0o755 });
      yield* runAdopt(
        fixture,
        makeService(() => Effect.die("unexpected")),
      );
      expect(NodeFS.readFileSync(fixture.shim, "utf8")).toContain(fixture.executable);
      expect(NodeFS.existsSync(plistPath(NodePath.dirname(fixture.home)))).toBe(false);
    } finally {
      NodeFS.rmSync(fixture.root, { recursive: true, force: true });
    }
  }),
);

it.effect("leaves pointers unchanged when the service version check fails", () =>
  Effect.gen(function* () {
    const fixture = makeHome();
    try {
      writePlist(NodePath.dirname(fixture.home), fixture.home);
      const old = renderPosixCliShim({
        executable: "/old/Velo.app/Contents/MacOS/Velo",
        entry: "/old/entry",
        shimPath: fixture.shim,
        t3Home: fixture.home,
      });
      NodeFS.writeFileSync(fixture.shim, old, { mode: 0o755 });
      const service = makeService(() =>
        Effect.fail(
          new BootService.BootServiceCommandError({
            step: "verifying the Velo app runtime",
            reason: "version mismatch",
          }),
        ),
      );
      const result = yield* Effect.exit(runAdopt(fixture, service));
      expect(Exit.isFailure(result)).toBe(true);
      expect(NodeFS.readFileSync(fixture.shim, "utf8")).toBe(old);
    } finally {
      NodeFS.rmSync(fixture.root, { recursive: true, force: true });
    }
  }),
);

it.effect("refuses a service plist belonging to another home before writing pointers", () =>
  Effect.gen(function* () {
    const fixture = makeHome();
    try {
      writePlist(NodePath.dirname(fixture.home), NodePath.join(fixture.root, "other", ".mtalk"));
      const old = renderPosixCliShim({
        executable: "/old/Velo.app/Contents/MacOS/Velo",
        entry: "/old/entry",
        shimPath: fixture.shim,
        t3Home: fixture.home,
      });
      NodeFS.writeFileSync(fixture.shim, old, { mode: 0o755 });
      const result = yield* Effect.exit(
        runAdopt(
          fixture,
          makeService(() => Effect.die("unexpected")),
        ),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(NodeFS.readFileSync(fixture.shim, "utf8")).toBe(old);
    } finally {
      NodeFS.rmSync(fixture.root, { recursive: true, force: true });
    }
  }),
);

it.effect("refuses the protected legacy home before writing pointers", () =>
  Effect.gen(function* () {
    const fixture = makeHome();
    const t3Home = NodePath.join(fixture.root, ".t3");
    try {
      const old = renderPosixCliShim({
        executable: "/old/Velo.app/Contents/MacOS/Velo",
        entry: "/old/entry",
        shimPath: fixture.shim,
        t3Home,
      });
      NodeFS.writeFileSync(fixture.shim, old, { mode: 0o755 });
      const result = yield* Effect.exit(
        runAdopt(
          fixture,
          makeService(() => Effect.die("unexpected")),
          t3Home,
        ),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(NodeFS.readFileSync(fixture.shim, "utf8")).toBe(old);
    } finally {
      NodeFS.rmSync(fixture.root, { recursive: true, force: true });
    }
  }),
);
