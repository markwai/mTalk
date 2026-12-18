import { describe, expect, it } from "vite-plus/test";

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
