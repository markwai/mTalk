import { expect, it } from "vite-plus/test";

import {
  applyBrandToText,
  isBrandOnlyChange,
  isBrandPath,
  LEGACY_IDENTITY_FILES,
} from "./brand.ts";

it("applies the brand map idempotently while preserving protected identifiers", () => {
  const source =
    "T3 Code and T3-Code are Velo's upstream names. mTalk runs beside a T3 Code install at ~/.t3. " +
    "The peer id is t3code-peer-link and the repo is github.com/markwai/mTalk.";
  const branded = applyBrandToText(source);
  expect(branded).toBe(
    "Velo and Velo are Velo's upstream names. Velo runs beside a T3 Code install at ~/.t3. " +
      "The peer id is t3code-peer-link and the repo is github.com/markwai/mTalk.",
  );
  expect(applyBrandToText(branded)).toBe(branded);
});

it("recognizes a fork conflict whose only change is the brand map", () => {
  expect(isBrandOnlyChange("apps/web/src/brand.ts", "T3 Code\n", "Velo\n")).toBe(true);
  expect(isBrandOnlyChange("apps/web/src/brand.ts", "T3 Code\n", "Velo\nextra\n")).toBe(false);
  expect(isBrandOnlyChange("apps/web/src/brand.test.ts", "T3 Code\n", "Velo\n")).toBe(true);
});

it("includes generated source documents and native sources in the sync brand surface", () => {
  expect(isBrandPath("apps/server/src/mtalk/app/bundledDocs.json")).toBe(true);
  expect(isBrandPath("apps/desktop/package.json")).toBe(true);
  expect(isBrandPath("apps/web/public/manifest.webmanifest")).toBe(true);
  expect(isBrandPath("apps/desktop/gnome-extension/captureService.js")).toBe(true);
  expect(isBrandPath("apps/mobile/plugins/withMtalkSceneDelegate.cjs")).toBe(true);
  expect(isBrandPath("apps/desktop/src/app/DesktopCliCommand.test.ts")).toBe(true);
  // Permission prompts, installer artwork and store metadata are copy a person reads too.
  expect(isBrandPath("apps/mobile/modules/t3-native-controls/ios/T3NativeImageViewer.swift")).toBe(
    true,
  );
  expect(isBrandPath("apps/desktop/resources/dmg/dmg-background-latest.svg")).toBe(true);
  expect(isBrandPath("apps/server/src/fixtures/upstream.test.ts")).toBe(false);
});

it("renames every stray former name, quoted or not", () => {
  // A blanket protection for quoted names once hid about a hundred of these from the map.
  const source =
    'label: "mTalk", title="mTalk", `mTalk (Dev)`, mTalk Desktop, mTalk · Laptop, Managed by mTalk, ~/mTalk/';
  expect(applyBrandToText(source)).toBe(
    'label: "Velo", title="Velo", `Velo (Dev)`, Velo Desktop, Velo · Laptop, Managed by Velo, ~/Velo/',
  );
});

it("keeps the names an install from before the rename still uses in one skipped file", () => {
  expect([...LEGACY_IDENTITY_FILES]).toEqual(["packages/shared/src/legacyIdentity.ts"]);
  for (const file of LEGACY_IDENTITY_FILES) expect(isBrandPath(file)).toBe(false);
  // Only real identifiers are protected: the GitHub repository and upstream's own wording.
  const kept =
    "https://github.com/markwai/mTalk/releases, repos/markwai/mTalk, T3 Code's trademarks, upstream T3 Code";
  expect(applyBrandToText(kept)).toBe(kept);
});
