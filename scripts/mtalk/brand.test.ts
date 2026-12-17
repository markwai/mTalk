import { expect, it } from "vite-plus/test";

import { applyBrandToText, isBrandOnlyChange, isBrandPath } from "./brand.ts";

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

it("includes generated source documents in the sync brand surface", () => {
  expect(isBrandPath("apps/server/src/mtalk/app/bundledDocs.json")).toBe(true);
  expect(isBrandPath("apps/desktop/package.json")).toBe(true);
  expect(isBrandPath("apps/web/public/manifest.webmanifest")).toBe(true);
  expect(isBrandPath("apps/desktop/gnome-extension/captureService.js")).toBe(true);
  expect(isBrandPath("apps/mobile/plugins/withMtalkSceneDelegate.cjs")).toBe(true);
  expect(isBrandPath("apps/desktop/src/app/DesktopCliCommand.test.ts")).toBe(true);
  expect(isBrandPath("apps/server/src/fixtures/upstream.test.ts")).toBe(false);
});

it("keeps compatibility names and upstream trademark wording stable", () => {
  const source =
    'mTalk (Alpha), "mTalk", mTalk Desktop, mTalk Web, mTalk · Laptop, mTalk+Mobile, Contents/MacOS/mTalk, T3 Code\'s trademarks';
  expect(applyBrandToText(source)).toBe(source);
});
