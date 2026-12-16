import { EnvironmentId } from "@t3tools/contracts";
import { parseNewThreadLink } from "@t3tools/client-runtime/prompt-links";
import { describe, expect, it } from "vite-plus/test";

import {
  linkedThreadDraftAction,
  promptLinkSearchFromParams,
  promptLinkScratchEnvironmentIds,
  stepPendingPromptLink,
} from "./prompt-link-model";

describe("promptLinkSearchFromParams", () => {
  it("round-trips decoded route params into the shared parser", () => {
    const search = promptLinkSearchFromParams({
      prompt: "Fix the bug & add tests = done?",
      repo: ["pingdotgg/t3code", "ignored/second"],
      provider: "codex",
      screen: "NewTask",
    });

    expect(parseNewThreadLink(search ?? "")).toEqual({
      ok: true,
      value: {
        kind: "new",
        prompt: { text: "Fix the bug & add tests = done?", hiddenCharacters: 0 },
        repository: {
          host: "github.com",
          path: "pingdotgg/t3code",
          url: "https://github.com/pingdotgg/t3code",
        },
        provider: "codex",
        model: null,
      },
    });
  });
});

describe("stepPendingPromptLink", () => {
  const waiting = "repo=t3tools%2Ft3code";

  it("holds a link on its screen until its target is ready, then resolves it once", () => {
    expect(stepPendingPromptLink(waiting, { screenOnStack: true, ready: false })).toEqual({
      pending: waiting,
      resolve: null,
    });
    expect(stepPendingPromptLink(waiting, { screenOnStack: true, ready: true })).toEqual({
      pending: null,
      resolve: waiting,
    });
  });
});

describe("linkedThreadDraftAction", () => {
  it("asks before replacing a draft that holds attachments, even with no or matching text", () => {
    expect(linkedThreadDraftAction("   ", "Hello", false)).toBe("fill");
    expect(linkedThreadDraftAction("Hello", "Hello", false)).toBe("keep");
    expect(linkedThreadDraftAction("", "Hello", true)).toBe("ask");
    expect(linkedThreadDraftAction("Hello", "Hello", true)).toBe("ask");
  });
});

describe("promptLinkScratchEnvironmentIds", () => {
  const first = EnvironmentId.make("first");
  const second = EnvironmentId.make("second");
  const offline = EnvironmentId.make("offline");
  const environments = [
    { environmentId: first, connectionState: "connected" as const },
    { environmentId: second, connectionState: "connected" as const },
    { environmentId: offline, connectionState: "reconnecting" as const },
  ];
  it("prefers connected machines that report a root", () => {
    expect(
      promptLinkScratchEnvironmentIds(
        environments,
        new Map([
          [second, { scratchWorkspaceRoot: "/scratch" }],
          [offline, { scratchWorkspaceRoot: "/scratch" }],
        ]),
      ),
    ).toEqual([second]);
  });
  it("offers every connected machine when none reports a root", () => {
    expect(promptLinkScratchEnvironmentIds(environments, new Map())).toEqual([first, second]);
  });
});
