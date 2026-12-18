// oxlint-disable effecttsgo/node-builtin-import -- Runs the migration only against isolated temporary paths.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "vite-plus/test";

const scriptPath = NodePath.resolve(import.meta.dirname, "migrate-to-velo.sh");

const OLD_ID = "com.markwai.mtalk";
const NEW_ID = "com.markwai.velo";
const OLD_LABEL = "com.markwai.mtalk.service";
const NEW_LABEL = "com.markwai.velo.service";

interface Fixture {
  readonly root: string;
  readonly apps: string;
  /** The user's home directory; the data folder is `.mtalk` inside it. */
  readonly userHome: string;
  readonly home: string;
  readonly agents: string;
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

const makeFixture = (options: { readonly service?: boolean } = {}): Fixture => {
  const service = options.service ?? true;
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "velo-migrate-test-")),
  );
  const apps = NodePath.join(root, "Applications");
  const userHome = NodePath.join(root, "home");
  const home = NodePath.join(userHome, ".mtalk");
  const agents = NodePath.join(userHome, "Library", "LaunchAgents");
  const release = NodePath.join(root, "release");
  const stubs = NodePath.join(root, "bin");
  const logs = NodePath.join(root, "logs");
  for (const dir of [apps, release, stubs, logs, agents, NodePath.join(root, "tmp")]) {
    NodeFS.mkdirSync(dir, { recursive: true });
  }
  NodeFS.mkdirSync(NodePath.join(logs, "loaded"));
  NodeFS.writeFileSync(NodePath.join(logs, "commands.log"), "");
  const database = NodePath.join(home, "userdata", "statev2.sqlite");
  NodeFS.mkdirSync(NodePath.dirname(database), { recursive: true });
  expect(database.startsWith(root)).toBe(true);
  const databaseSetup = NodeChildProcess.spawnSync("sqlite3", [
    database,
    "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT); INSERT INTO effect_sql_migrations VALUES (148, 'Current');",
  ]);
  if (databaseSetup.status !== 0) throw new Error(`${databaseSetup.stdout}${databaseSetup.stderr}`);

  // launchd, reduced to what the script asks of it: which labels are loaded, and their pids.
  writeExecutable(
    NodePath.join(stubs, "launchctl"),
    `#!/bin/sh
loaded="$VELO_TEST_LOGS/loaded"
case "$1" in
  print)
    label=\${2##*/}
    [ -f "$loaded/$label" ] || exit 113
    printf 'pid = %s\\n' "$(cat "$loaded/$label")"
    ;;
  bootout)
    label=\${2##*/}
    printf 'bootout %s\\n' "$label" >> "$VELO_TEST_LOG"
    [ -f "$loaded/$label" ] || exit 3
    rm -f "$loaded/$label"
    ;;
  bootstrap)
    label=$(basename "$3" .plist)
    printf 'bootstrap %s\\n' "$label" >> "$VELO_TEST_LOG"
    if [ "$label" != "${NEW_LABEL}" ] || [ "\${MTALK_TEST_NO_READY:-0}" = 1 ]; then
      printf '%s\\n' 100 > "$loaded/$label"
      exit 0
    fi
    # launchd runs the launcher, and the launcher starts the server as its child.
    (
      (sleep 60) &
      server_pid=$!
      printf '%s\\n' "$server_pid" > "$VELO_TEST_SERVER_PID"
      state=$(sed -n 's#.*<string>\\(.*\\)</string>.*#\\1#p' "$3" | tail -n 1)/userdata
      mkdir -p "$state"
      printf '%s\\n' "{\\"version\\":1,\\"pid\\":$server_pid,\\"port\\":4773,\\"origin\\":\\"http://127.0.0.1:4773\\",\\"startedAt\\":\\"2026-12-17T00:00:00Z\\",\\"serviceManaged\\":true}" > "$state/server-runtime.json"
      while [ ! -f "$VELO_TEST_STOP" ]; do sleep 1; done
      kill "$server_pid" 2>/dev/null || true
    ) &
    printf '%s\\n' "$!" > "$loaded/$label"
    cp "$loaded/$label" "$VELO_TEST_LAUNCHD_PID"
    while [ ! -f "$VELO_TEST_SERVER_PID" ]; do sleep 0.01; done
    : > "$VELO_TEST_READY"
    ;;
  *)
    printf '%s\\n' "$1" >> "$VELO_TEST_LOG"
    ;;
esac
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
  for (const name of ["osascript", "open", "lsregister"]) {
    writeExecutable(
      NodePath.join(stubs, name),
      `#!/bin/sh\nprintf '${name} %s\\n' "$*" >> "$VELO_TEST_LOG"\n`,
    );
  }
  writeExecutable(NodePath.join(stubs, "lsappinfo"), "#!/bin/sh\nexit 0\n");
  writeExecutable(NodePath.join(stubs, "xattr"), "#!/bin/sh\nexit 0\n");
  writeExecutable(
    NodePath.join(stubs, "codesign"),
    `#!/bin/sh
[ "\${MTALK_TEST_CODESIGN_FAIL:-0}" = 1 ] && exit 1
exit 0
`,
  );
  writeExecutable(NodePath.join(stubs, "ditto"), '#!/bin/sh\ncp -R "$1" "$2"\n');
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
  name=\${url##*/}
  [ -f "$VELO_TEST_RELEASE/$name" ] || exit 22
  cp "$VELO_TEST_RELEASE/$name" "$output"
  exit 0
fi
printf '%s\\n' '[{"tag_name":"fleet-test"}]'
`,
  );

  NodeFS.mkdirSync(NodePath.join(home, "bin"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, "bin", "mtalk"), `old ${apps}/mTalk.app\n`);
  if (service) {
    NodeFS.mkdirSync(NodePath.join(home, "runtime", "versions", "1.0.0"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(home, "runtime", "launcher"), { recursive: true });
    for (const dir of ["versions/1.0.0", "launcher"]) {
      NodeFS.writeFileSync(NodePath.join(home, "runtime", dir, "t3"), `old ${apps}/mTalk.app\n`);
      NodeFS.writeFileSync(NodePath.join(home, "runtime", dir, ".install-complete"), "old\n");
    }
    NodeFS.writeFileSync(NodePath.join(home, "runtime", "service-state.json"), "old-state\n");
    NodeFS.writeFileSync(
      NodePath.join(agents, `${OLD_LABEL}.plist`),
      servicePlist(OLD_LABEL, home),
    );
    NodeFS.writeFileSync(NodePath.join(logs, "loaded", OLD_LABEL), "100\n");
  }

  return { root, apps, userHome, home, agents, release, stubs, logs };
};

const servicePlist = (label: string, home: string) =>
  `<key>Label</key>\n<string>${label}</string>\n<key>T3CODE_HOME</key>\n<string>${home}</string>\n`;

const makeApp = (
  path: string,
  name: "mTalk" | "Velo",
  bundleId: string,
  executableScript: string,
) => {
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
  NodeFS.writeFileSync(NodePath.join(path, "Contents", "Info.plist"), appInfo(bundleId));
  writeExecutable(executable, executableScript);
  NodeFS.writeFileSync(entry, "entry\n");
};

const oldExecutable = `#!/bin/sh
exit 0
`;

// Stands in for the new bundle: its version check, and what \`__adopt-app\` does to a data folder.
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
  printf '%s\\n' "$app" > "$home/bin/velo"
  plist="$HOME/Library/LaunchAgents/${NEW_LABEL}.plist"
  if [ -f "$plist" ]; then
    # Like the real command, refuse a launch agent that serves another folder.
    served=$(sed -n '/<key>T3CODE_HOME<\\/key>/{n;s#.*<string>\\(.*\\)</string>.*#\\1#p;}' "$plist")
    if [ -n "$served" ] && [ "$served" != "$home" ]; then
      printf '%s\n' "The service plist belongs to another home, not $home." >&2
      exit 1
    fi
    printf '<key>Label</key>\\n<string>${NEW_LABEL}</string>\\n<key>Adopted</key>\\n<string>%s</string>\\n' "$home" > "$plist"
  fi
  if [ "\${MTALK_TEST_ADOPT_FAIL:-0}" = 1 ]; then exit 1; fi
fi
`;

const prepareRelease = (fixture: Fixture, bundleId = NEW_ID) => {
  const app = NodePath.join(fixture.root, "release-app", "Velo.app");
  makeApp(app, "Velo", bundleId, veloExecutable);
  const archive = NodePath.join(fixture.release, "Velo-macos-arm64.tar.gz");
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
  NodeFS.writeFileSync(fixture.release + "/SHA256SUMS", `${checksum}  Velo-macos-arm64.tar.gz\n`);
};

const pointers = (home: string) => [
  NodePath.join(home, "runtime", "versions", "1.0.0", "t3"),
  NodePath.join(home, "runtime", "launcher", "t3"),
  NodePath.join(home, "bin", "mtalk"),
];

const setPointers = (fixture: Fixture, appName: "mTalk" | "Velo") => {
  const app = NodePath.join(fixture.apps, `${appName}.app`);
  for (const pointer of pointers(fixture.home)) {
    if (NodeFS.existsSync(NodePath.dirname(pointer))) NodeFS.writeFileSync(pointer, `${app}\n`);
  }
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

const commands = (fixture: Fixture) =>
  NodeFS.readFileSync(NodePath.join(fixture.logs, "commands.log"), "utf8");

/** The one folder the script keeps the old app, launchers and launch agent in. */
const backupDir = (home: string) => {
  const retired = NodeFS.readdirSync(NodePath.join(home, "stage", "retired.noindex"));
  expect(retired).toHaveLength(1);
  return NodePath.join(home, "stage", "retired.noindex", retired[0]!);
};

const runMigration = (
  fixture: Fixture,
  extra: Record<string, string | undefined> = {},
  args: string[] = [],
) => {
  // Every path the script can reach is under the fixture: its flags, HOME, TMPDIR and PATH stubs.
  for (const path of [
    fixture.apps,
    fixture.userHome,
    fixture.home,
    fixture.agents,
    fixture.release,
    fixture.stubs,
    fixture.logs,
    NodePath.join(fixture.root, "tmp"),
  ]) {
    expect(path.startsWith(`${fixture.root}/`)).toBe(true);
  }
  for (const stub of ["launchctl", "osascript", "open", "lsregister", "lsappinfo", "codesign"]) {
    expect(NodeFS.existsSync(NodePath.join(fixture.stubs, stub))).toBe(true);
  }
  const result = NodeChildProcess.spawnSync(
    "bash",
    [scriptPath, "--apps-dir", fixture.apps, ...args, "--release", "fleet-test"],
    {
      cwd: fixture.root,
      encoding: "utf8",
      env: {
        HOME: fixture.userHome,
        TMPDIR: NodePath.join(fixture.root, "tmp"),
        PATH: `${fixture.stubs}:/usr/bin:/bin`,
        VELO_ARCH: "arm64",
        VELO_RELEASE_BASE_URL: "https://fixture.invalid/fleet-test",
        VELO_LSREGISTER: NodePath.join(fixture.stubs, "lsregister"),
        VELO_MIGRATE_TIMEOUT: "1",
        VELO_QUIT_TIMEOUT: "1",
        VELO_STOP_TIMEOUT: "1",
        VELO_TEST_RELEASE: fixture.release,
        VELO_TEST_LOGS: fixture.logs,
        VELO_TEST_LOG: fixture.logs + "/commands.log",
        VELO_TEST_READY: fixture.logs + "/ready",
        VELO_TEST_LAUNCHD_PID: fixture.logs + "/launchd.pid",
        VELO_TEST_SERVER_PID: fixture.logs + "/server.pid",
        VELO_TEST_STOP: fixture.logs + "/stop",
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

it("moves an mTalk.app install to the new bundle, launch agent and command, and keeps the old app", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    const result = runMigration(fixture);
    expect(result.code, result.output).toBe(0);
    expect(
      NodeFS.readFileSync(NodePath.join(fixture.apps, "Velo.app/Contents/Info.plist"), "utf8"),
    ).toContain(NEW_ID);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(false);
    const backup = backupDir(fixture.home);
    expect(NodeFS.existsSync(NodePath.join(backup, "mTalk.app/Contents/MacOS/mTalk"))).toBe(true);
    for (const kept of [
      "runtime/versions/1.0.0/.install-complete",
      "runtime/launcher/.install-complete",
      "runtime/service-state.json",
      "bin-mtalk",
      "old-service.plist",
    ]) {
      expect(NodeFS.existsSync(NodePath.join(backup, kept)), kept).toBe(true);
    }
    // The command works under both names, and both run the new bundle.
    for (const pointer of [...pointers(fixture.home), NodePath.join(fixture.home, "bin", "velo")]) {
      expect(NodeFS.readFileSync(pointer, "utf8")).toContain("Velo.app");
    }
    // The launch agent is re-registered under the new label, with the old one stopped first.
    expect(NodeFS.existsSync(NodePath.join(fixture.agents, `${OLD_LABEL}.plist`))).toBe(false);
    expect(
      NodeFS.readFileSync(NodePath.join(fixture.agents, `${NEW_LABEL}.plist`), "utf8"),
    ).toContain(`<key>Adopted</key>\n<string>${fixture.home}</string>`);
    const log = commands(fixture);
    expect(log.indexOf(`bootout ${OLD_LABEL}`)).toBeGreaterThanOrEqual(0);
    expect(log.indexOf(`bootout ${OLD_LABEL}`)).toBeLessThan(log.indexOf(`bootstrap ${NEW_LABEL}`));
    expect(log).not.toContain("kickstart");
    expect(log).toContain(`lsregister -f ${fixture.apps}/Velo.app`);
    expect(log).toContain(`open ${fixture.apps}/Velo.app`);
    // The data folder stays where it is unless asked.
    expect(NodeFS.lstatSync(fixture.home).isDirectory()).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(fixture.userHome, ".velo"))).toBe(false);
    expect(result.output).toContain("Always Allow");
    expect(result.output).toContain("Privacy & Security");
  } finally {
    cleanupFixture(fixture);
  }
});

it("replaces an early Velo.app that still has the old bundle id, on a Mac with no service", () => {
  const fixture = makeFixture({ service: false });
  try {
    makeApp(NodePath.join(fixture.apps, "Velo.app"), "Velo", OLD_ID, oldExecutable);
    setPointers(fixture, "Velo");
    prepareRelease(fixture);
    const result = runMigration(fixture);
    expect(result.code, result.output).toBe(0);
    expect(
      NodeFS.readFileSync(NodePath.join(fixture.apps, "Velo.app/Contents/Info.plist"), "utf8"),
    ).toContain(NEW_ID);
    const backup = backupDir(fixture.home);
    expect(
      NodeFS.readFileSync(NodePath.join(backup, "Velo.app/Contents/Info.plist"), "utf8"),
    ).toContain(OLD_ID);
    expect(NodeFS.existsSync(NodePath.join(fixture.home, "bin", "velo"))).toBe(true);
    expect(commands(fixture)).not.toContain("bootstrap");
    expect(NodeFS.existsSync(NodePath.join(fixture.agents, `${NEW_LABEL}.plist`))).toBe(false);
    // A second run finds nothing left to do.
    const again = runMigration(fixture);
    expect(again.code, again.output).toBe(0);
    expect(again.output).toContain("already migrated");
  } finally {
    cleanupFixture(fixture);
  }
});

it("finishes an interrupted run when the new Velo.app is already beside mTalk.app", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    makeApp(NodePath.join(fixture.apps, "Velo.app"), "Velo", NEW_ID, veloExecutable);
    // No release is offered: the installed bundle must be reused.
    const result = runMigration(fixture);
    expect(result.code, result.output).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(fixture.agents, `${NEW_LABEL}.plist`))).toBe(true);
    expect(result.output).toContain("Migration complete");
  } finally {
    cleanupFixture(fixture);
  }
});

it("prints already migrated when the new bundle, label and command are all in place", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "Velo.app"), "Velo", NEW_ID, veloExecutable);
    setPointers(fixture, "Velo");
    NodeFS.writeFileSync(NodePath.join(fixture.home, "bin", "velo"), `${fixture.apps}/Velo.app\n`);
    NodeFS.renameSync(
      NodePath.join(fixture.agents, `${OLD_LABEL}.plist`),
      NodePath.join(fixture.agents, `${NEW_LABEL}.plist`),
    );
    const result = runMigration(fixture);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain("already migrated");
    expect(commands(fixture)).toBe("");
  } finally {
    cleanupFixture(fixture);
  }
});

it("refuses a database newer than Velo knows, before touching anything", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    setMigrationHead(fixture, 149);
    const result = runMigration(fixture);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("newer Velo release");
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(false);
    expect(NodeFS.readFileSync(NodePath.join(fixture.home, "bin", "mtalk"), "utf8")).toContain(
      "mTalk.app",
    );
    expect(commands(fixture)).toBe("");
  } finally {
    cleanupFixture(fixture);
  }
});

it("copies an older database aside before Velo upgrades it", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    setMigrationHead(fixture, 147);
    const result = runMigration(fixture);
    expect(result.code, result.output).toBe(0);
    const snapshot = NodePath.join(backupDir(fixture.home), "database", "statev2.sqlite");
    const head = NodeChildProcess.spawnSync(
      "sqlite3",
      ["-readonly", snapshot, "SELECT MAX(migration_id) FROM effect_sql_migrations;"],
      { encoding: "utf8" },
    );
    expect(head.stdout.trim()).toBe("147");
    expect(result.output).toContain("cannot open it afterwards");
    // The copy is taken while nothing runs: after the old service stops, before Velo starts.
    const log = commands(fixture);
    expect(log.indexOf(`bootout ${OLD_LABEL}`)).toBeLessThan(log.indexOf(`bootstrap ${NEW_LABEL}`));
  } finally {
    cleanupFixture(fixture);
  }
});

it.each([
  ["version", { MTALK_TEST_VERSION_FAIL: "1" }, false],
  ["adoption", { MTALK_TEST_ADOPT_FAIL: "1" }, true],
] as const)("puts the old install back after a %s failure", (_name, env, stopped) => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    const before = pointers(fixture.home).map((pointer) => NodeFS.readFileSync(pointer, "utf8"));
    const plist = NodeFS.readFileSync(NodePath.join(fixture.agents, `${OLD_LABEL}.plist`), "utf8");
    const result = runMigration(fixture, env);
    expect(result.code).not.toBe(0);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(false);
    expect(pointers(fixture.home).map((pointer) => NodeFS.readFileSync(pointer, "utf8"))).toEqual(
      before,
    );
    expect(NodeFS.existsSync(NodePath.join(fixture.home, "bin", "velo"))).toBe(false);
    expect(NodeFS.readFileSync(NodePath.join(fixture.agents, `${OLD_LABEL}.plist`), "utf8")).toBe(
      plist,
    );
    expect(NodeFS.existsSync(NodePath.join(fixture.agents, `${NEW_LABEL}.plist`))).toBe(false);
    const log = commands(fixture);
    if (stopped) {
      // The service the script stopped is running again under its old label.
      expect(log).toContain(`bootstrap ${OLD_LABEL}`);
      expect(NodeFS.existsSync(NodePath.join(fixture.logs, "loaded", OLD_LABEL))).toBe(true);
      expect(result.output).toContain("previous install is back");
    } else {
      expect(log).toBe("");
    }
    expect(NodeFS.readdirSync(fixture.apps)).toEqual(["mTalk.app"]);
  } finally {
    cleanupFixture(fixture);
  }
});

it("keeps Velo and asks for a re-run when the started service never answers", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    const result = runMigration(fixture, { MTALK_TEST_NO_READY: "1", VELO_MIGRATE_TIMEOUT: "2" });
    expect(result.code).not.toBe(0);
    // Velo has started on the data, so nothing goes back: both bundles stay, pointing at Velo.
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "mTalk.app"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(fixture.home, "bin", "mtalk"), "utf8")).toContain(
      "Velo.app",
    );
    expect(NodeFS.existsSync(NodePath.join(fixture.agents, `${NEW_LABEL}.plist`))).toBe(true);
    expect(commands(fixture)).not.toContain(`bootstrap ${OLD_LABEL}`);
    expect(result.output).toContain("re-run");
  } finally {
    cleanupFixture(fixture);
  }
});

it("rejects a ready server whose parent is not the new launchd owner", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    const result = runMigration(fixture, {
      MTALK_TEST_BAD_PARENT: "1",
      VELO_MIGRATE_TIMEOUT: "2",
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
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    const result = runMigration(fixture, { T3_BOOT_SERVICE_UNIT: `${OLD_LABEL}.plist` });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("Terminal.app");
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(false);
    expect(commands(fixture)).toBe("");
  } finally {
    cleanupFixture(fixture);
  }
});

it("refuses a release built before the bundle identifier changed", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture, OLD_ID);
    const result = runMigration(fixture);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain(`it must be ${NEW_ID}`);
    expect(NodeFS.readdirSync(fixture.apps)).toEqual(["mTalk.app"]);
    expect(commands(fixture)).toBe("");
  } finally {
    cleanupFixture(fixture);
  }
});

it("stops and restores when another server still owns the data folder", () => {
  const fixture = makeFixture({ service: false });
  const owner = NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" });
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    NodeFS.writeFileSync(
      NodePath.join(fixture.home, "userdata", "server-runtime.json"),
      JSON.stringify({ version: 1, pid: owner.pid, origin: "http://127.0.0.1:4773" }),
    );
    const result = runMigration(fixture);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain(`pid ${owner.pid}`);
    expect(NodeFS.readdirSync(fixture.apps)).toEqual(["mTalk.app"]);
    expect(NodeFS.readFileSync(NodePath.join(fixture.home, "bin", "mtalk"), "utf8")).toContain(
      "mTalk.app",
    );
  } finally {
    owner.kill("SIGKILL");
    cleanupFixture(fixture);
  }
});

it("refuses a server that owns server-owner.sqlite before runtime state is published", () => {
  const fixture = makeFixture({ service: false });
  let owner: NodeSqlite.DatabaseSync | undefined;
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    const ownerLock = NodePath.join(fixture.home, "userdata", "server-owner.sqlite");
    owner = new NodeSqlite.DatabaseSync(ownerLock);
    owner.exec("BEGIN EXCLUSIVE;");
    const result = runMigration(fixture);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("server-owner.sqlite is locked");
    expect(NodeFS.existsSync(NodePath.join(fixture.apps, "Velo.app"))).toBe(false);
    expect(commands(fixture)).not.toContain("bootstrap");
    expect(commands(fixture)).not.toContain("bootout");
  } finally {
    owner?.close();
    cleanupFixture(fixture);
  }
});

it("renames the data folder only with --move-home, and leaves a link at the old path", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    const moved = NodePath.join(fixture.userHome, ".velo");
    const result = runMigration(fixture, {}, ["--move-home"]);
    expect(result.code, result.output).toBe(0);
    expect(NodeFS.lstatSync(moved).isDirectory()).toBe(true);
    // Paths recorded under the old name (worktrees, Git, scripts) still resolve.
    expect(NodeFS.lstatSync(fixture.home).isSymbolicLink()).toBe(true);
    expect(NodeFS.realpathSync(fixture.home)).toBe(moved);
    expect(NodeFS.existsSync(NodePath.join(moved, "userdata", "statev2.sqlite"))).toBe(true);
    // The folder moves only while nothing runs, and Velo is told the new path.
    const log = commands(fixture);
    expect(log.indexOf(`bootout ${OLD_LABEL}`)).toBeLessThan(log.indexOf(`bootstrap ${NEW_LABEL}`));
    expect(
      NodeFS.readFileSync(NodePath.join(fixture.agents, `${NEW_LABEL}.plist`), "utf8"),
    ).toContain(`<key>Adopted</key>\n<string>${moved}</string>`);
    expect(NodeFS.existsSync(NodePath.join(backupDir(moved), "mTalk.app"))).toBe(true);
    expect(result.output).toContain(`uses ${moved}`);
  } finally {
    cleanupFixture(fixture);
  }
});

it("moves the data folder back when a --move-home run fails before Velo starts", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    const plist = NodeFS.readFileSync(NodePath.join(fixture.agents, `${OLD_LABEL}.plist`), "utf8");
    const result = runMigration(fixture, { MTALK_TEST_ADOPT_FAIL: "1" }, ["--move-home"]);
    expect(result.code).not.toBe(0);
    expect(NodeFS.lstatSync(fixture.home).isDirectory()).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(fixture.userHome, ".velo"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(fixture.home, "userdata", "statev2.sqlite"))).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(fixture.agents, `${OLD_LABEL}.plist`), "utf8")).toBe(
      plist,
    );
    expect(NodeFS.readdirSync(fixture.apps)).toEqual(["mTalk.app"]);
    expect(commands(fixture)).toContain(`bootstrap ${OLD_LABEL}`);
  } finally {
    cleanupFixture(fixture);
  }
});

/** Stands in for a crash between renaming the data folder and linking the old path to it. */
const crashBeforeLink = (fixture: Fixture) =>
  writeExecutable(
    NodePath.join(fixture.stubs, "ln"),
    `#!/bin/sh
case "$*" in *"/.mtalk") kill -KILL "$PPID"; exit 1 ;; esac
exec /bin/ln "$@"
`,
  );

it("finishes a --move-home run that stopped before linking the old path", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "mTalk.app"), "mTalk", OLD_ID, oldExecutable);
    prepareRelease(fixture);
    const moved = NodePath.join(fixture.userHome, ".velo");
    crashBeforeLink(fixture);
    const interrupted = runMigration(fixture, {}, ["--move-home"]);
    expect(interrupted.code).not.toBe(0);
    expect(NodeFS.lstatSync(moved).isDirectory()).toBe(true);
    expect(NodeFS.existsSync(fixture.home)).toBe(false);

    NodeFS.rmSync(NodePath.join(fixture.stubs, "ln"));
    const resumed = runMigration(fixture, {}, ["--move-home"]);
    expect(resumed.code, resumed.output).toBe(0);
    expect(NodeFS.realpathSync(fixture.home)).toBe(moved);
    expect(NodeFS.existsSync(NodePath.join(moved, "stage", "velo-home-move"))).toBe(false);
    // The launch agent still named the old path; Velo is handed the folder it serves now.
    expect(
      NodeFS.readFileSync(NodePath.join(fixture.agents, `${NEW_LABEL}.plist`), "utf8"),
    ).toContain(`<key>Adopted</key>\n<string>${moved}</string>`);
  } finally {
    cleanupFixture(fixture);
  }
});

it("restores the old path's link before reporting a Mac already migrated", () => {
  const fixture = makeFixture();
  try {
    makeApp(NodePath.join(fixture.apps, "Velo.app"), "Velo", NEW_ID, veloExecutable);
    setPointers(fixture, "Velo");
    NodeFS.writeFileSync(NodePath.join(fixture.home, "bin", "velo"), `${fixture.apps}/Velo.app\n`);
    NodeFS.writeFileSync(
      NodePath.join(fixture.agents, `${NEW_LABEL}.plist`),
      servicePlist(NEW_LABEL, fixture.home),
    );
    NodeFS.rmSync(NodePath.join(fixture.agents, `${OLD_LABEL}.plist`));
    crashBeforeLink(fixture);
    const interrupted = runMigration(fixture, {}, ["--move-home"]);
    expect(interrupted.code).not.toBe(0);
    expect(NodeFS.existsSync(fixture.home)).toBe(false);

    NodeFS.rmSync(NodePath.join(fixture.stubs, "ln"));
    const rerun = runMigration(fixture);
    expect(rerun.code, rerun.output).toBe(0);
    expect(rerun.output).toContain("already migrated");
    expect(NodeFS.realpathSync(fixture.home)).toBe(NodePath.join(fixture.userHome, ".velo"));
  } finally {
    cleanupFixture(fixture);
  }
});
