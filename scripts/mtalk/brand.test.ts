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
    "The peer id is t3code-peer-link and the repo is github.com/markwai/mTalk. " +
    "Open pages in T3's browser and set it up on this host. Send feedback about Velo to the T3 team. " +
    "Install this version as the `t3` command. Remove t3 from this machine: the launcher.";
  const branded = applyBrandToText(source);
  expect(branded).toBe(
    "Velo and Velo are Velo's upstream names. Velo runs beside a T3 Code install at ~/.t3. " +
      "The peer id is t3code-peer-link and the repo is github.com/markwai/mTalk. " +
      "Open pages in T3's browser and set it up on this host. Send feedback about Velo to the T3 team. " +
      "Install this version as the `t3` command. Remove t3 from this machine: the launcher.",
  );
  expect(applyBrandToText(branded)).toBe(branded);
});

it("scopes CLI copy replacements without changing identifiers or URLs", () => {
  const source =
    "Run `t3 up`, install t3@1.2.3, or run npx t3 serve, and use ~/.t3/userdata. T3's browser is ready. " +
    'T3 Connect stays available. Command.make("t3") and t3_feedback remain stable.';
  expect(applyBrandToText(source, "apps/server/src/cli/up.ts")).toBe(
    "Run `velo up`, install velo@1.2.3, or run npx t3 serve, and use ~/.t3/userdata. Velo's browser is ready. " +
      'T3 Connect stays available. Command.make("t3") and t3_feedback remain stable.',
  );
  expect(applyBrandToText(source, "apps/server/src/other.ts")).toBe(
    "Run `t3 up`, install t3@1.2.3, or run npx t3 serve, and use ~/.t3/userdata. T3's browser is ready. " +
      'T3 Connect stays available. Command.make("t3") and t3_feedback remain stable.',
  );
});

it("brands upstream CLI docs and protects package commands", () => {
  const upstream =
    "See [Install T3 Code](./install.md#command-line) for installation (`curl -fsSL https://t3.codes/install.sh | sh`, `irm https://t3.codes/install.ps1 | iex`, or `npx t3@latest`).\n" +
    "Remove the launcher (keeps `~/.t3/userdata` and `service.env`).\n" +
    "Run `t3 thread list` or `t3 pair` from a terminal.";
  const branded = applyBrandToText(upstream, "docs/user/cli.md");
  expect(branded).toBe(
    "See [Install Velo](./install.md#command-line) for installation instructions.\n" +
      "Remove the launcher (keeps ~/.velo/userdata and service.env, while older installs keep their existing folder).\n" +
      "Run `velo thread list` or `velo pair` from a terminal.",
  );
  expect(applyBrandToText(branded, "docs/user/cli.md")).toBe(branded);
  expect(
    applyBrandToText(
      "Run `t3 thread start`; keep ~/.t3 and npx t3@latest.",
      "docs/user/outside-agents.md",
    ),
  ).toBe("Run `velo thread start`; keep ~/.t3 and npx t3@latest.");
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
