// oxlint-disable effecttsgo/node-builtin-import -- Runs the rendered launcher in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { type CliShimTarget, renderCliShim } from "./DesktopCliShim.ts";
import { renderPosixCliShim } from "@t3tools/shared/cliShim";

const directories: Array<string> = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const tempRoot = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cli-shim-"));
  directories.push(root);
  return root;
};

const writeExecutable = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, { mode: 0o755 });
};

const writeShim = (root: string, target: CliShimTarget) => {
  const shim = NodePath.join(root, "bin", "t3");
  writeExecutable(shim, renderCliShim({ target, shimPath: shim, t3Home: `${root}/home` }));
  return shim;
};

const run = (shim: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
  NodeChildProcess.spawnSync(shim, args, {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });

const REPORTER =
  '#!/bin/sh\necho "node=$ELECTRON_RUN_AS_NODE cli=$T3CODE_CLI_PATH home=$T3CODE_HOME appimage=$APPIMAGE"\nprintf "%s\\n" "$@"\nexit 3\n';

const fakeAppImage = (canMount = true, app = REPORTER) => {
  const root = tempRoot();
  const image = NodePath.join(root, "image");
  writeExecutable(NodePath.join(image, "t3code"), app);
  const appImage = NodePath.join(root, "Velo.AppImage");
  writeExecutable(
    appImage,
    [
      "#!/bin/sh",
      `if [ "$1" = --appimage-extract ]; then cp -R '${image}' squashfs-root; exit 0; fi`,
      '[ "$1" = --appimage-mount ] || exit 9',
      '[ -n "$APPIMAGE_EXTRACT_AND_RUN" ] && exit 8',
      // Like the FUSE runtime, any of these unmounts. fd 3 reports to the test when it is open.
      // Trapped before the mount is announced, or the test's probe can arrive first and be lost.
      "trap 'echo unmounted >&3 2>/dev/null; exit 0' TERM HUP INT",
      "trap 'echo mounted >&3 2>/dev/null' WINCH",
      `echo $$ >'${root}/mounter.pid'`,
      canMount ? `echo '${image}'` : 'echo "Cannot mount AppImage"; exit 1',
      "while :; do sleep 0.05; done",
      "",
    ].join("\n"),
  );
  const shim = writeShim(root, { kind: "appimage", appImage, executableName: "t3code" });
  return { root, image, appImage, shim };
};

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const hasSetsid = NodeChildProcess.spawnSync("setsid", ["true"]).status === 0;

describe("renderCliShim", () => {
  // The server skips its compile cache only under APPIMAGE; each mount path is new.
  it("tells the CLI it runs from the mounted AppImage", () => {
    const { appImage, shim } = fakeAppImage();
    const result = run(shim, ["--version"]);
    expect(result.status).toBe(3);
    expect(result.stdout).toContain(`appimage=${appImage}`);
    const closedStdin = NodeChildProcess.spawnSync("sh", ["-c", '"$0" --version <&-', shim]);
    expect(closedStdin.status).toBe(3);
  });

  // AppImageLauncher's binfmt-bypass runs the runtime as a child, and a caller that ignores HUP
  // leaves both ignoring it on top of the TERM the shim ignores.
  it.skipIf(!hasSetsid)("tears down the whole mounter session on exit", () => {
    const root = tempRoot();
    const image = NodePath.join(root, "image");
    // The CLI empties the mount, as the server's files leave it once the image is unmounted.
    writeExecutable(NodePath.join(image, "t3code"), '#!/bin/sh\nrm -f "$0"\nexit 3\n');
    const runtime = NodePath.join(root, "runtime");
    writeExecutable(
      runtime,
      [
        "#!/bin/sh",
        "trap '' HUP TERM",
        `echo $$ >'${root}/runtime.pid'`,
        `echo '${image}'`,
        "while :; do sleep 60; done",
        "",
      ].join("\n"),
    );
    const appImage = NodePath.join(root, "Velo.AppImage");
    writeExecutable(
      appImage,
      [
        "#!/bin/sh",
        '[ "$1" = --appimage-mount ] || exit 9',
        "trap '' HUP",
        `echo $$ >'${root}/wrapper.pid'`,
        `'${runtime}' &`,
        "wait",
        "",
      ].join("\n"),
    );
    const shim = writeShim(root, { kind: "appimage", appImage, executableName: "t3code" });
    const pids: Array<number> = [];
    try {
      expect(run(shim, ["--version"]).status).toBe(3);
      for (const name of ["wrapper.pid", "runtime.pid"]) {
        pids.push(Number(NodeFS.readFileSync(NodePath.join(root, name), "utf8")));
      }
      expect(pids.filter(isAlive)).toEqual([]);
      expect(NodeFS.existsSync(image)).toBe(false);
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  });

  it("keeps the install's T3 home under sudo, unless one is set", () => {
    const root = tempRoot();
    writeExecutable(NodePath.join(root, "app"), REPORTER);
    const shim = writeShim(root, {
      kind: "direct",
      executable: NodePath.join(root, "app"),
      entry: "/bin.mjs",
    });
    expect(run(shim, []).stdout).toContain(`home=${root}/home`);
    expect(run(shim, [], { HOME: root, T3CODE_HOME: "/elsewhere" }).stdout).toContain(
      "home=/elsewhere",
    );
    // Without HOME, a T3CODE_HOME can't be checked against ~/.t3, so the install's home wins.
    expect(run(shim, [], { T3CODE_HOME: "/elsewhere" }).stdout).toContain(
      `home=${root}/home appimage=`,
    );
    expect(run(shim, [], { MTALK_HOME: "/mtalk", T3CODE_HOME: "/t3" }).stdout).toContain(
      "home=/mtalk",
    );
    expect(
      run(shim, [], {
        VELO_HOME: "/velo",
        MTALK_HOME: "/mtalk",
        T3CODE_HOME: "/t3",
      }).stdout,
    ).toContain("home=/velo");
    // A Terminal set up for upstream T3 Code names its own folder, which is never this app's.
    const user = NodePath.join(NodeFS.realpathSync(root), "user");
    NodeFS.mkdirSync(NodePath.join(user, ".t3"), { recursive: true });
    for (const t3Home of [`${user}/.t3`, "~/.t3", `${user}//.t3/`]) {
      expect(run(shim, [], { HOME: user, T3CODE_HOME: t3Home }).stdout, t3Home).toContain(
        `home=${root}/home appimage=`,
      );
    }
    expect(run(shim, [], { HOME: user, T3CODE_HOME: `${user}/dev` }).stdout).toContain(
      `home=${user}/dev appimage=`,
    );
    const relative = NodeChildProcess.spawnSync("./bin/t3", [], { cwd: root, encoding: "utf8" });
    expect(relative.stdout).toContain(`cli=${shim}`);
  });

  it("runs an installed app's server directly", () => {
    const root = tempRoot();
    const executable = NodePath.join(root, "opt", "Velo", "t3code");
    writeExecutable(executable, REPORTER);
    const shim = writeShim(root, {
      kind: "direct",
      executable,
      entry: "/opt/T3's/app.asar/bin.mjs",
    });
    expect(run(shim, ["browser", "setup"]).stdout.split("\n").slice(1)).toEqual([
      "/opt/T3's/app.asar/bin.mjs",
      "browser",
      "setup",
      "",
    ]);
  });

  it("quotes a missing-app message so command substitution cannot run", () => {
    const root = tempRoot();
    const marker = NodePath.join(root, "marker");
    const fakeCommand = NodePath.join(root, "bin", "velo");
    writeExecutable(fakeCommand, `#!/bin/sh\necho called > '${marker}'\n`);
    const missingApp = NodePath.join(root, "missing-app");
    const shim = NodePath.join(root, "bin", "rendered");
    writeExecutable(
      shim,
      renderPosixCliShim({
        executable: missingApp,
        entry: NodePath.join(root, "entry"),
        shimPath: shim,
        t3Home: NodePath.join(root, "home"),
        movedMessage: "Run `velo service install` to repair this command.",
      }),
    );
    for (const path of [root, marker, fakeCommand, missingApp, shim]) {
      expect(path.startsWith(root)).toBe(true);
    }
    const result = NodeChildProcess.spawnSync(shim, [], {
      encoding: "utf8",
      env: { PATH: NodePath.join(root, "bin") },
    });
    expect(result.status).toBe(127);
    expect(NodeFS.existsSync(marker)).toBe(false);
  });

  it("writes a Windows launcher that keeps cmd from reinterpreting paths", () => {
    const executable = "C:\\Apps\\R&whoami&X 100%\\!CHANNEL!\\Velo.exe";
    const script = renderCliShim({
      target: { kind: "windows", executable, entry: "C:\\Apps\\server.asar\\bin.mjs" },
      shimPath: "C:\\Users\\José\\.t3\\bin\\t3.cmd",
      t3Home: "C:\\Users\\José\\.t3",
    });
    const lines = script.split("\r\n");
    expect(lines).toContain("setlocal EnableExtensions DisableDelayedExpansion");
    expect(lines).toContain("chcp 65001 >nul");
    expect(lines).toContain('if exist "C:\\Apps\\R&whoami&X 100%%\\!CHANNEL!\\Velo.exe" goto run');
    const bare = lines.filter(
      (line) => line.includes("whoami") && !/"[^"]*whoami[^"]*"/.test(line),
    );
    expect(bare).toEqual([]);
    expect(lines).toContain('set "T3CODE_CLI_PATH=C:\\Users\\José\\.t3\\bin\\t3.cmd"');
    // Upstream's own data folder never becomes this app's.
    expect(lines).toContain('if /i "%T3CODE_HOME%"=="%USERPROFILE%\\.t3" set "T3CODE_HOME="');
  });
});
