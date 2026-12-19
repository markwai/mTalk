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
  expect(isBrandPath("apps/server/src/velo/app/bundledDocs.json")).toBe(true);
  expect(isBrandPath("apps/desktop/package.json")).toBe(true);
  expect(isBrandPath("apps/web/public/manifest.webmanifest")).toBe(true);
  expect(isBrandPath("apps/desktop/gnome-extension/captureService.js")).toBe(true);
  expect(isBrandPath("apps/mobile/plugins/withVeloSceneDelegate.cjs")).toBe(true);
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

it("scopes CLI copy replacements without changing identifiers or URLs", () => {
  const source =
    "Run `t3 up`, install t3@1.2.3, or run npx t3 serve, and use ~/.t3/userdata. T3's browser is ready. " +
    'T3 Connect stays available. Command.make("t3") and t3_feedback remain stable.';
  expect(applyBrandToText(source, "apps/server/src/cli/up.ts")).toBe(
    "Run `velo up`, install velo@1.2.3, or run npx t3 serve, and use ~/.t3/userdata. Velo's browser is ready. " +
      'T3 Connect stays available. Command.make("t3") and t3_feedback remain stable.',
  );
  expect(applyBrandToText(source, "apps/server/src/other.ts")).toBe(source);
});

it("keeps package commands and replaces the upstream uninstall advice", () => {
  const upstream =
    "This t3 runs from a Node script, so it was installed by npm or built from source. Remove it the same way (`npm uninstall -g t3`, or delete the checkout).\n" +
    "Run `t3 uninstall` after npm uninstall -g t3, pnpm install -g t3, yarn remove t3, or bun add t3.";
  const branded = applyBrandToText(upstream, "apps/server/src/cli/uninstall.ts");
  expect(branded).toBe(
    "This Velo runs from a Node script or a source checkout. Delete the checkout to remove it.\n" +
      "Run `velo uninstall` after npm uninstall -g t3, pnpm install -g t3, yarn remove t3, or bun add t3.",
  );
  expect(applyBrandToText(branded, "apps/server/src/cli/uninstall.ts")).toBe(branded);
});

it("keeps the upstream launcher names in uninstall comments", () => {
  const source =
    "/** Whether `launcher` is a link, unedited `t3` script, or unedited `t3.cmd`. */\n" +
    "/** The `t3` launchers in the install bin dir. */";
  expect(applyBrandToText(source, "apps/server/src/cli/uninstall.ts")).toBe(source);
});

it("protects a package command without masking later copy on the same line", () => {
  const source =
    "Run `npm install foo` then `t3 serve`. Install with `npm install -g @opencode/cli`. T3 Code's update button works.";
  expect(applyBrandToText(source, "apps/server/src/cli/serve.ts")).toBe(
    "Run `npm install foo` then `velo serve`. Install with `npm install -g @opencode/cli`. Velo's update button works.",
  );
});

it("brands the Velo CLI and browser setup hints without changing package identifiers", () => {
  const pair =
    "pairCommand: `npx t3@${target.descriptor.serverVersion} pair${baseDirArgs}`\n" +
    "`Pair with the matching CLI instead: \\`${this.pairCommand}\\`.`,";
  const brandedPair = applyBrandToText(pair, "apps/server/src/cli/pair.ts");
  expect(brandedPair).toContain("pairCommand: `velo pair${baseDirArgs}`");
  expect(brandedPair).toContain("Use the Velo CLI from Velo ${this.serverVersion}");
  expect(applyBrandToText(brandedPair, "apps/server/src/cli/pair.ts")).toBe(brandedPair);

  expect(
    applyBrandToText(
      'return { need: "sandbox", command: "sudo npx t3 browser setup" };',
      "packages/client-runtime/src/preview/serverBrowserStream.ts",
    ),
  ).toBe('return { need: "sandbox", command: "sudo velo browser setup" };');

  const widget = applyBrandToText(
    'refresh: "Open T3 to refresh", tapToConnect: "Tap to connect in T3", app: "T3"',
    "apps/mobile/src/widgets/SubscriptionUsage.tsx",
  );
  expect(widget).toBe(
    'refresh: "Open Velo to refresh", tapToConnect: "Tap to connect in Velo", app: "T3"',
  );
  expect(
    applyBrandToText(
      'refresh: msg`Open ${{ app: "T3" }} to refresh`',
      "apps/mobile/src/widgets/subscriptionUsageSnapshot.ts",
    ),
  ).toBe('refresh: msg`Open ${{ app: "Velo" }} to refresh`');
  expect(applyBrandToText(widget, "apps/mobile/src/widgets/SubscriptionUsage.tsx")).toBe(widget);
});

it("brands the separate headless browser warning", () => {
  const source =
    "The desktop app did not take this tab. It runs in T3's separate headless browser.";
  const branded = applyBrandToText(source, "apps/server/src/preview/ServerBrowser.ts");
  expect(branded).toBe(
    "The desktop app did not take this tab. It runs in Velo's separate headless browser.",
  );
  expect(applyBrandToText(branded, "apps/server/src/preview/ServerBrowser.ts")).toBe(branded);
});

it("brands managed policy command help", () => {
  expect(
    applyBrandToText(
      'Run "t3 policy check" on a policy file.',
      "apps/server/src/policy/policyTemplates.ts",
    ),
  ).toBe('Run "velo policy check" on a policy file.');
});

it("removes the unavailable Connect example from Velo up help", () => {
  const source = [
    'description: "Allow access through T3 Connect with your T3 account. Turn off with --no-connect.",',
    'description: "Ask nothing. Keep the access settings; a new machine gets T3 Connect. A restart stops running agent turns.",',
    '{ command: "t3 up --connect", description: "Turn on T3 Connect. Keep other settings." },',
    'userMessage: "T3 Connect is unavailable in this build.",',
  ].join("\n");
  const branded = applyBrandToText(source, "apps/server/src/cli/up.ts");
  expect(branded).toContain("Velo has no cloud relay");
  expect(branded).not.toContain("T3 Connect");
  expect(branded).toContain("Keep the access settings. A restart");
  expect(branded).not.toContain('--connect", description: "Turn on');
  expect(applyBrandToText(branded, "apps/server/src/cli/up.ts")).toBe(branded);
});
