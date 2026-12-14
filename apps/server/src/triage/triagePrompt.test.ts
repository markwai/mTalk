// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { TRIAGE_PLAYBOOK } from "./triagePrompt.ts";

it("matches the canonical triage playbook with mTalk identity", () => {
  // Older releases fetch the repository playbook.
  const canonicalPath = NodePath.join(
    import.meta.dirname,
    "../../../../.github/triage/PLAYBOOK.md",
  );
  assert.equal(
    TRIAGE_PLAYBOOK,
    NodeFS.readFileSync(canonicalPath, "utf8")
      .replaceAll("T3 Code", "mTalk")
      .replaceAll("app.t3.codes", "localhost")
      .replaceAll("pingdotgg/t3code", "markwai/mTalk"),
  );
});
