// oxlint-disable effecttsgo/node-builtin-import -- Builds a throwaway home directory to resolve against.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import {
  LEGACY_HOME_DIRNAME,
  LEGACY_LINK_CLIENT_NAME_PREFIX,
  LEGACY_URL_SCHEME,
} from "./legacyIdentity.ts";
import {
  APP_LINK_PROTOCOL,
  displayLinkLabel,
  HOME_DIRNAME,
  linkClientMachineName,
  pickHomeDirname,
} from "./productIdentity.ts";
import { configuredProductHome, POSIX_CONFIGURED_HOME, productHomeConfig } from "./productHome.ts";

describe("pickHomeDirname", () => {
  const withFolders =
    (...present: string[]) =>
    (relativePath: string) =>
      present.includes(relativePath);

  it("keeps an install from before the rename where it is, and gives a new one the current name", () => {
    expect(pickHomeDirname(withFolders())).toBe(HOME_DIRNAME);
    expect(pickHomeDirname(withFolders(LEGACY_HOME_DIRNAME))).toBe(LEGACY_HOME_DIRNAME);
    // A stray empty folder under the current name must not hide the install that has the data.
    expect(pickHomeDirname(withFolders(LEGACY_HOME_DIRNAME, HOME_DIRNAME))).toBe(
      LEGACY_HOME_DIRNAME,
    );
    // Once the data has moved, the former name is only a link to it.
    expect(
      pickHomeDirname(withFolders(LEGACY_HOME_DIRNAME, HOME_DIRNAME, `${HOME_DIRNAME}/userdata`)),
    ).toBe(HOME_DIRNAME);
  });
});

describe("names an older build still uses", () => {
  it("reads a peer-link session label under either prefix and shows the current one", () => {
    expect(linkClientMachineName("Velo · Laptop")).toBe("Laptop");
    expect(linkClientMachineName(`${LEGACY_LINK_CLIENT_NAME_PREFIX}Laptop`)).toBe("Laptop");
    expect(linkClientMachineName("ChatGPT")).toBeNull();
    expect(displayLinkLabel(`${LEGACY_LINK_CLIENT_NAME_PREFIX}Laptop`)).toBe("Velo · Laptop");
    expect(displayLinkLabel("Velo · Laptop")).toBe("Velo · Laptop");
    expect(displayLinkLabel("ChatGPT")).toBe("ChatGPT");
  });

  it("accepts app links on every channel of the current and former scheme, and nothing else", () => {
    for (const scheme of ["velo", "velo-dev", "velo-preview", LEGACY_URL_SCHEME]) {
      expect(APP_LINK_PROTOCOL.test(`${scheme}:`)).toBe(true);
    }
    expect(APP_LINK_PROTOCOL.test(`${LEGACY_URL_SCHEME}-dev:`)).toBe(true);
    expect(APP_LINK_PROTOCOL.test("https:")).toBe(false);
    expect(APP_LINK_PROTOCOL.test("velocity:")).toBe(false);
  });
});

describe("configuredProductHome", () => {
  it("never takes upstream's ~/.t3 from T3CODE_HOME, however it is spelled", () => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "velo-home-")),
    );
    try {
      const home = NodePath.join(root, "user");
      NodeFS.mkdirSync(NodePath.join(home, ".t3"), { recursive: true });
      NodeFS.symlinkSync(NodePath.join(home, ".t3"), NodePath.join(root, "t3-link"));
      const read = (env: Record<string, string>) => configuredProductHome({ HOME: home, ...env });
      for (const spelling of [
        `${home}/.t3`,
        "~/.t3",
        `${home}/.t3/`,
        `${home}//./.t3`,
        NodePath.join(root, "t3-link"),
      ]) {
        expect(read({ T3CODE_HOME: spelling }), spelling).toBeUndefined();
      }
      // Before upstream T3 Code has created it, too.
      NodeFS.rmSync(NodePath.join(home, ".t3"), { recursive: true });
      expect(read({ T3CODE_HOME: "~/.t3" })).toBeUndefined();
      // Any other folder still works, and the app's own names still win.
      expect(read({ T3CODE_HOME: `${home}/dev-home` })).toBe(`${home}/dev-home`);
      expect(read({ MTALK_HOME: "/mtalk", T3CODE_HOME: "~/.t3" })).toBe("/mtalk");
      expect(read({ VELO_HOME: "/velo", MTALK_HOME: "/mtalk", T3CODE_HOME: "/t3" })).toBe("/velo");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores T3CODE_HOME in the shell version when HOME is unset, since ~/.t3 can't be ruled out", () => {
    const run = (env: Record<string, string>) =>
      NodeChildProcess.execFileSync(
        "/bin/sh",
        ["-c", `${POSIX_CONFIGURED_HOME}\nvelo_configured_home`],
        {
          env: { PATH: "/usr/bin:/bin", ...env },
          encoding: "utf8",
        },
      );
    expect(run({ T3CODE_HOME: `${NodeOS.homedir()}/.t3` })).toBe("");
    expect(run({ T3CODE_HOME: "/srv/velo" })).toBe("");
    expect(run({ HOME: "/nonexistent-velo-test-home", T3CODE_HOME: "/srv/velo" })).toBe(
      "/srv/velo",
    );
    expect(run({ MTALK_HOME: "/mtalk" })).toBe("/mtalk");
  });

  it.effect("applies the same rule when read through Effect config", () =>
    Effect.gen(function* () {
      const home = "/nonexistent-velo-test-home";
      expect(yield* productHomeConfig).toBeUndefined();
      expect(
        yield* productHomeConfig.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { HOME: home, T3CODE_HOME: "/srv" } }),
            ),
          ),
        ),
      ).toBe("/srv");
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { HOME: "/nonexistent-velo-test-home", T3CODE_HOME: "~/.t3" },
          }),
        ),
      ),
    ),
  );
});
