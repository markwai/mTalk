// oxlint-disable effecttsgo/node-builtin-import -- Runs the migration only against isolated temporary paths.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

const scriptPath = NodePath.resolve(import.meta.dirname, "migrate-to-velo.sh");

interface Fixture {
  readonly root: string;
  readonly apps: string;
  readonly home: string;
  readonly release: string;
  readonly stubs: string;
  readonly logs: string;
}

const writeExecutable = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, { mode: 0o755 });
  NodeFS.chmodSync(path, 0o755);
};

const appInfo = (id: string) =>
  `<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key>\n<string>${id}</string></dict></plist>\n`;

const makeFixture = (): Fixture => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "velo-migrate-test-"));
  const apps = NodePath.join(root, "Applications");
  const home = NodePath.join(root, "home", ".mtalk");
  const release = NodePath.join(root, "release");
  const stubs = NodePath.join(root, "bin");
  const logs = NodePath.join(root, "logs");
  NodeFS.mkdirSync(apps, { recursive: true });
  NodeFS.mkdirSync(release, { recursive: true });
  NodeFS.mkdirSync(stubs, { recursive: true });
  NodeFS.mkdirSync(logs, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(logs, "commands.log"), "");
  const database = NodePath.join(home, "userdata", "statev2.sqlite");
  NodeFS.mkdirSync(NodePath.dirname(database), { recursive: true });
  expect(database.startsWith(root)).toBe(true);
  const databaseSetup = NodeChildProcess.spawnSync("sqlite3", [
    database,
    "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT); INSERT INTO effect_sql_migrations VALUES (148, 'Current');",
  ]);
  if (databaseSetup.status !== 0) throw new Error(`${databaseSetup.stdout}${databaseSetup.stderr}`);

  writeExecutable(
    NodePath.join(stubs, "launchctl"),
    `#!/bin/sh
if [ "$1" = print ]; then
  if [ -f "$VELO_TEST_READY" ]; then
    printf 'pid = %s\\n' "$(cat "$VELO_TEST_LAUNCHD_PID")"
  else
    printf '%s\\n' 'pid = 100'
  fi
  exit 0
fi
if [ "$1" = kickstart ]; then
  printf '%s\\n' kickstart >> "$VELO_TEST_LOG"
  if [ "\${MTALK_TEST_NO_READY:-0}" = 1 ]; then exit 0; fi
  (
    (sleep 60) &
    server_pid=$!
    printf '%s\\n' "$server_pid" > "$VELO_TEST_SERVER_PID"
    mkdir -p "$VELO_TEST_HOME/userdata"
    printf '%s\\n' "{\\"version\\":1,\\"pid\\":$server_pid,\\"port\\":4773,\\"origin\\":\\"http://127.0.0.1:4773\\",\\"startedAt\\":\\"2026-12-17T00:00:00Z\\",\\"serviceManaged\\":true}" > "$VELO_TEST_HOME/userdata/server-runtime.json"
    while [ ! -f "$VELO_TEST_STOP" ]; do sleep 1; done
    kill "$server_pid" 2>/dev/null || true
  ) &
  launchd_pid=$!
  printf '%s\\n' "$launchd_pid" > "$VELO_TEST_LAUNCHD_PID"
  while [ ! -f "$VELO_TEST_SERVER_PID" ] || [ ! -f "$VELO_TEST_HOME/userdata/server-runtime.json" ]; do sleep 0.01; done
  : > "$VELO_TEST_READY"
fi
`,
  );
  writeExecutable(
    NodePath.join(stubs, "ps"),
    `#!/bin/sh
if [ "\${MTALK_TEST_BAD_PARENT:-0}" = 1 ] && [ "$1" = -o ] && [ -f "$VELO_TEST_SERVER_PID" ]; then
  requested=""
  for arg in "$@"; do requested="$arg"; done
  if [ "$requested" = "$(cat "$VELO_TEST_SERVER_PID")" ]; then printf '%s\\n' 999; exit 0; fi
fi
exec /bin/ps "$@"
`,
  );
  writeExecutable(
    NodePath.join(stubs, "osascript"),
    `#!/bin/sh
printf '%s\\n' osascript >> "$VELO_TEST_LOG"
`,
  );
  writeExecutable(
    NodePath.join(stubs, "open"),
    `#!/bin/sh
printf 'open %s\\n' "$*" >> "$VELO_TEST_LOG"
`,
  );
  writeExecutable(
    NodePath.join(stubs, "lsregister"),
    `#!/bin/sh
printf 'lsregister %s\\n' "$*" >> "$VELO_TEST_LOG"
`,
  );
  writeExecutable(NodePath.join(stubs, "lsappinfo"), "#!/bin/sh\nexit 0\n");
  writeExecutable(NodePath.join(stubs, "xattr"), "#!/bin/sh\nexit 0\n");
  writeExecutable(
    NodePath.join(stubs, "codesign"),
    `#!/bin/sh
[ "\${MTALK_TEST_CODESIGN_FAIL:-0}" = 1 ] && exit 1
exit 0
`,
  );
  writeExecutable(
    NodePath.join(stubs, "ditto"),
    `#!/bin/sh
cp -R "$1" "$2"
`,
  );
  writeExecutable(
    NodePath.join(stubs, "curl"),
    `#!/bin/sh
url=""
output=""
for arg in "$@"; do
  case "$arg" in
    -o) next=1 ;;
    *)
      if [ "\${next:-0}" = 1 ]; then output="$arg"; next=0; else url="$arg"; fi
      ;;
  esac
done
case "$url" in
  http://127.0.0.1:*)
    [ -f "$VELO_TEST_READY" ] || exit 22
    exit 0
    ;;
esac
if [ -n "$output" ]; then
  case "$url" in
    */SHA256SUMS) cp "$VELO_TEST_RELEASE/SHA256SUMS" "$output" ;;
    *) cp "$VELO_TEST_RELEASE/Velo-darwin-arm64.tar.gz" "$output" ;;
  esac
  exit 0
fi
printf '%s\\n' '[{"tag_name":"fleet-test"}]'
`,
  );

  const userHome = NodePath.dirname(home);
  NodeFS.mkdirSync(NodePath.join(home, "runtime", "versions", "1.0.0"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(home, "runtime", "launcher"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(home, "bin"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(home, "runtime", "versions", "1.0.0", "t3"),
    "old /Applications/mTalk.app\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(home, "runtime", "versions", "1.0.0", ".install-complete"),
    "old\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(home, "runtime", "launcher", "t3"),
    "old /Applications/mTalk.app\n",
  );
  NodeFS.writeFileSync(NodePath.join(home, "runtime", "launcher", ".install-complete"), "old\n");
  NodeFS.writeFileSync(NodePath.join(home, "runtime", "service-state.json"), "old-state\n");
  NodeFS.writeFileSync(NodePath.join(home, "runtime", "restart-pending"), "old-pending\n");
  NodeFS.writeFileSync(NodePath.join(home, "bin", "mtalk"), "old /Applications/mTalk.app\n");
  NodeFS.mkdirSync(NodePath.join(userHome, "Library", "LaunchAgents"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(userHome, "Library", "LaunchAgents", "com.markwai.mtalk.service.plist"),
    `<key>Label</key>\n<string>com.markwai.mtalk.service</string>\n<key>T3CODE_HOME</key>\n<string>${home}</string>\n`,
  );

  return { root, apps, home, release, stubs, logs };
};

const makeApp = (path: string, name: "mTalk" | "Velo", executableScript: string) => {
  const executable = NodePath.join(path, "Contents", "MacOS", name);
  const entry = NodePath.join(
    path,
    "Contents",
    "Resources",
    "app.asar",
    "apps",
    "server",
    "dist",
    "bin.mjs",
  );
  NodeFS.mkdirSync(NodePath.dirname(entry), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(path, "Contents", "Info.plist"), appInfo("com.markwai.mtalk"));
  writeExecutable(executable, executableScript);
  NodeFS.writeFileSync(entry, "entry\n");
};

const oldExecutable = `#!/bin/sh
exit 0
`;

const veloExecutable = `#!/bin/sh
if [ "$1" = "--version" ]; then
  [ "\${MTALK_TEST_VERSION_FAIL:-0}" = 1 ] && exit 1
  printf '%s\\n' 'v1.0.0'
  exit 0
fi
if [ "$1" = "-e" ]; then
  exec node "$@"
fi
if [ "$2" = "__adopt-app" ]; then
  for arg in "$@"; do
    if [ "$arg" = "--print-migration-level" ]; then
      printf '%s\\n' "\${VELO_TEST_MIGRATION_HEAD:-148}"
      exit 0
    fi
  done
  home="$4"
  app="$(cd "$(dirname "$0")/../.." && pwd -P)"
  for pointer in "$home"/runtime/versions/*/t3 "$home/runtime/launcher/t3" "$home/bin/mtalk"; do
    [ -e "$pointer" ] || continue
    printf '%s\\n' "$app" > "$pointer"
  done
  if [ "\${MTALK_TEST_ADOPT_FAIL:-0}" = 1 ]; then exit 1; fi
fi
`;

const prepareRelease = (fixture: Fixture) => {
  const app = NodePath.join(fixture.root, "release-app", "Velo.app");
  makeApp(app, "Velo", veloExecutable);
  const archive = NodePath.join(fixture.release, "Velo-darwin-arm64.tar.gz");
  for (const path of [fixture.root, app, archive, fixture.release]) {
    expect(path.startsWith(fixture.root)).toBe(true);
  }
  const tar = NodeChildProcess.spawnSync("tar", [
    "-czf",
    archive,
    "-C",
    NodePath.dirname(app),
    "Velo.app",
  ]);
  if (tar.status !== 0) throw new Error(`${tar.stdout}${tar.stderr}`);
  const checksum = NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(archive))
    .digest("hex");
  NodeFS.writeFileSync(fixture.release + "/SHA256SUMS", `${checksum}  Velo-darwin-arm64.tar.gz\n`);
};

const setPointers = (fixture: Fixture, appName: "mTalk" | "Velo") => {
  const app = NodePath.join(fixture.apps, `${appName}.app`);
  for (const pointer of [
    NodePath.join(fixture.home, "runtime", "versions", "1.0.0", "t3"),
    NodePath.join(fixture.home, "runtime", "launcher", "t3"),
    NodePath.join(fixture.home, "bin", "mtalk"),
  ])
    NodeFS.writeFileSync(pointer, `${app}\n`);
};

const setMigrationHead = (fixture: Fixture, head: number) => {
  const database = NodePath.join(fixture.home, "userdata", "statev2.sqlite");
  expect(database.startsWith(fixture.root)).toBe(true);
  const result = NodeChildProcess.spawnSync("sqlite3", [
    database,
    `DELETE FROM effect_sql_migrations; INSERT INTO effect_sql_migrations VALUES (${head}, 'Current');`,
  ]);
  if (result.status !== 0) throw new Error(`${result.stdout}${result.stderr}`);
};

const runMigration = (
  fixture: Fixture,
  extra: Record<string, string | undefined> = {},
  args: string[] = [],
) => {
  for (const path of [
    fixture.apps,
    fixture.home,
    fixture.release,
    fixture.stubs,
    fixture.logs,
    NodePath.join(fixture.stubs, "lsregister"),
    scriptPath,
    NodePath.join(fixture.logs, "commands.log"),
    NodePath.join(fixture.logs, "ready"),
    NodePath.join(fixture.logs, "launchd.pid"),
    NodePath.join(fixture.logs, "server.pid"),
    NodePath.join(fixture.logs, "stop"),
    NodePath.join(fixture.stubs, "ps"),
  ]) {
    expect(path === scriptPath || path.startsWith(fixture.root)).toBe(true);
  }
  const result = NodeChildProcess.spawnSync(
    "bash",
    [
      scriptPath,
      "--apps-dir",
      fixture.apps,
      "--home",
      fixture.home,
      ...args,
      "--release",
      "fleet-test",
    ],
    {
      cwd: fixture.root,
      encoding: "utf8",
      env: {
        HOME: NodePath.join(fixture.root, "home"),
        PATH: `${fixture.stubs}:/usr/bin:/bin`,
        MTALK_ARCH: "arm64",
        MTALK_RELEASE_BASE_URL: "https://fixture.invalid/fleet-test",
        MTALK_LSREGISTER: NodePath.join(fixture.stubs, "lsregister"),
        VELO_TEST_RELEASE: fixture.release,
        VELO_TEST_LOG: fixture.logs + "/commands.log",
        VELO_TEST_READY: fixture.logs + "/ready",
        VELO_TEST_LAUNCHD_PID: fixture.logs + "/launchd.pid",
        VELO_TEST_SERVER_PID: fixture.logs + "/server.pid",
        VELO_TEST_STOP: fixture.logs + "/stop",
        VELO_TEST_HOME: fixture.home,
        MTALK_MIGRATE_TIMEOUT: "1",
        ...extra,
      },
    },
  );
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
};

const cleanupFixture = (fixture: Fixture) => {
  NodeFS.writeFileSync(NodePath.join(fixture.logs, "stop"), "stop\n");
  for (const name of ["server.pid", "launchd.pid"]) {
    const path = NodePath.join(fixture.logs, name);
    if (!NodeFS.existsSync(path)) continue;
    try {
      process.kill(Number(NodeFS.readFileSync(path, "utf8")), "SIGKILL");
    } catch {}
  }
  NodeFS.rmSync(fixture.root, { recursive: true, force: true });
};

it("migrates beside mTalk, adopts all pointers, retains markers, and retires the old app", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", oldExecutable);
    prepareRelease(fixture);
    const result = runMigration(fixture);
    expect(result.code, result.output).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(false);
    const retired = NodeFS.readdirSync(NodePath.join(fixture.home, "stage", "retired.noindex"));
    expect(retired).toHaveLength(1);
    const backup = NodePath.join(fixture.home, "stage", "retired.noindex", retired[0]!);
    expect(
      NodeFS.existsSync(NodePath.join(backup, "runtime", "versions", "1.0.0", ".install-complete")),
    ).toBe(true);
    expect(
      NodeFS.existsSync(NodePath.join(backup, "runtime", "launcher", ".install-complete")),
    ).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(backup, "runtime", "service-state.json"))).toBe(true);
    for (const pointer of [
      NodePath.join(fixture.home, "runtime", "versions", "1.0.0", "t3"),
      NodePath.join(fixture.home, "runtime", "launcher", "t3"),
      NodePath.join(fixture.home, "bin", "mtalk"),
    ]) {
      expect(NodeFS.readFileSync(pointer, "utf8")).toContain("Velo.app");
    }
    expect(NodeFS.readFileSync(NodePath.join(fixture.logs, "commands.log"), "utf8")).toContain(
      "kickstart",
    );
  } finally {
    cleanupFixture(fixture);
  }
});

it("reuses an existing verified Velo when both bundles exist and pointers name mTalk", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", oldExecutable);
    makeApp(NodePath.join(fixture.apps, "Velo.app"), "Velo", veloExecutable);
    setPointers(fixture, "mTalk");
    const result = runMigration(fixture);
    expect(result.code, result.output).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(false);
    expect(result.output).toContain("Migration complete");
  } finally {
    cleanupFixture(fixture);
  }
});

it("finishes the switch-over when pointers already name Velo", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", oldExecutable);
    makeApp(NodePath.join(fixture.apps, "Velo.app"), "Velo", veloExecutable);
    setPointers(fixture, "Velo");
    const result = runMigration(fixture);
    expect(result.code, result.output).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(false);
    expect(result.output).toContain("Migration complete");
  } finally {
    cleanupFixture(fixture);
  }
});

it("prints already migrated when only Velo exists and pointers name Velo", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "Velo.app"), "Velo", veloExecutable);
    setPointers(fixture, "Velo");
    const result = runMigration(fixture);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain("already migrated");
  } finally {
    cleanupFixture(fixture);
  }
});

it.each([
  ["behind", 147, "Update mTalk to the latest release first"],
  ["ahead", 149, "newer Velo release"],
] as const)("refuses a database that is %s of Velo's migration level", (_name, head, message) => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", oldExecutable);
    prepareRelease(fixture);
    setMigrationHead(fixture, head);
    const result = runMigration(fixture);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain(message);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(false);
    expect(NodeFS.readFileSync(NodePath.join(fixture.home, "bin", "mtalk"), "utf8")).toContain(
      "mTalk.app",
    );
    expect(NodeFS.readFileSync(NodePath.join(fixture.logs, "commands.log"), "utf8")).not.toContain(
      "kickstart",
    );
  } finally {
    cleanupFixture(fixture);
  }
});

it.each([
  ["version", { MTALK_TEST_VERSION_FAIL: "1" }],
  ["adoption", { MTALK_TEST_ADOPT_FAIL: "1" }],
] as const)("restores pointers and leaves mTalk after %s failure", (_name, env) => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", oldExecutable);
    prepareRelease(fixture);
    const before = NodeFS.readFileSync(NodePath.join(fixture.home, "bin", "mtalk"), "utf8");
    const result = runMigration(fixture, env);
    expect(result.code).not.toBe(0);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(false);
    expect(NodeFS.readFileSync(NodePath.join(fixture.home, "bin", "mtalk"), "utf8")).toBe(before);
  } finally {
    cleanupFixture(fixture);
  }
});

it("keeps Velo and asks for a re-run when the restarted service never answers", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", oldExecutable);
    prepareRelease(fixture);
    const result = runMigration(fixture, { MTALK_TEST_NO_READY: "1", MTALK_MIGRATE_TIMEOUT: "2" });
    expect(result.code).not.toBe(0);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(fixture.home, "bin", "mtalk"), "utf8")).toContain(
      "Velo.app",
    );
    expect(result.output).toContain("re-run");
  } finally {
    cleanupFixture(fixture);
  }
});

it("rejects a ready server whose parent is not the new launchd owner", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", oldExecutable);
    prepareRelease(fixture);
    const result = runMigration(fixture, {
      MTALK_TEST_BAD_PARENT: "1",
      MTALK_MIGRATE_TIMEOUT: "2",
    });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("did not become ready");
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(fixture.home, "bin", "mtalk"), "utf8")).toContain(
      "Velo.app",
    );
  } finally {
    cleanupFixture(fixture);
  }
});

it("refuses a service-hosted process before download or writes", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", oldExecutable);
    const result = runMigration(fixture, { T3_BOOT_SERVICE_UNIT: "com.markwai.mtalk.service" });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("Terminal.app");
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(false);
  } finally {
    cleanupFixture(fixture);
  }
});
