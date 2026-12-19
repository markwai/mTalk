// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_CLERK_JWT_TEMPLATE=template_root\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_root\nT3CODE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_local\nT3CODE_CLERK_JWT_TEMPLATE=template_local\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_local\nT3CODE_RELAY_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).T3CODE_RELAY_URL).toBe(
      "https://local.example.test",
    );
    expect(
      loadRepoEnv({
        baseEnv: {
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
          T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
          T3CODE_RELAY_URL: "https://ci.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
      VITE_CLERK_JWT_TEMPLATE: "template_ci",
      EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "template_ci",
      T3CODE_RELAY_URL: "https://ci.example.test",
      VITE_T3CODE_RELAY_URL: "https://ci.example.test",
    });
  });

  it("loads Velo feedback inbox values from the rename-specific env files", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.mtalk.local"),
      "VELO_FEEDBACK_INBOX_URL=https://legacy.example.test\nVELO_FEEDBACK_INBOX_TOKEN=legacy-token\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.velo.local"),
      "VELO_FEEDBACK_INBOX_URL=https://velo.example.test\nVELO_FEEDBACK_INBOX_TOKEN=velo-token\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot, includeFeedbackInbox: true })).toMatchObject({
      VELO_FEEDBACK_INBOX_URL: "https://velo.example.test",
      VELO_FEEDBACK_INBOX_TOKEN: "velo-token",
    });
  });

  it("keeps feedback inbox credentials out of the dev-runner environment", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.velo.local"),
      "VELO_FEEDBACK_INBOX_URL=https://velo.example.test\nVELO_FEEDBACK_INBOX_TOKEN=velo-token\n",
    );

    const devRunnerEnv = loadRepoEnv({
      baseEnv: {
        VELO_FEEDBACK_INBOX_URL: "https://process.example.test",
        VELO_FEEDBACK_INBOX_TOKEN: "process-token",
      },
      includeFeedbackInbox: false,
      repoRoot,
    });
    expect(devRunnerEnv).not.toHaveProperty("VELO_FEEDBACK_INBOX_URL");
    expect(devRunnerEnv).not.toHaveProperty("VELO_FEEDBACK_INBOX_TOKEN");
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
