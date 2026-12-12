import { describe, expect, it } from "vite-plus/test";
import { SourceControlProviderKind, type PullRequestListEntry } from "@t3tools/contracts";
import {
  preferGateEntry,
  pullRequestIsAuthoredByViewer,
  reviewGateQueueKey,
  reviewGateQueueRevalidation,
  reviewGateQueueRow,
  reviewGateQueueRows,
  reviewGateRequestHtml,
  type ReviewGateQueueEntry,
} from "./reviewGateQueue";

function entry(patch: Partial<ReviewGateQueueEntry> = {}): ReviewGateQueueEntry {
  return {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: "project" as PullRequestListEntry["projectId"],
    projectTitle: "Project",
    repository: "hamminghq/signalspace",
    number: 12,
    title: "Improve the review flow",
    url: "https://github.com/hamminghq/signalspace/pull/12",
    author: { login: "markwai", name: null, avatarUrl: null },
    headSha: "a".repeat(40),
    headBranch: "feature/review-flow",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 1,
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-11T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
    checksState: "passing",
    reviewGate: { state: "ready", snapshotAt: "2026-12-11T23:00:00Z" },
    ...patch,
  };
}

const NOW = Date.parse("2026-12-12T00:00:00Z");

describe("review gate queue", () => {
  it("uses Fleet for bot-only approvals and respects a later human approval", () => {
    const bot = entry({ reviewDecision: "approved", botApprovalOnly: true });
    expect(reviewGateQueueRow(bot, NOW)?.state).toBe("ready");
    expect(reviewGateQueueRow({ ...bot, reviewGate: undefined }, NOW)?.state).toBe("blocked");
    expect(
      reviewGateQueueRow({ ...bot, reviewGate: { ...bot.reviewGate!, state: "waiting" } }, NOW)
        ?.state,
    ).toBe("waiting");
    const human = entry({ reviewDecision: "approved", updatedAt: "2026-12-11T23:30:00Z" });
    expect(reviewGateQueueRow(human, NOW)?.state).toBe("approved");
    expect(preferGateEntry(bot, human, NOW)).toBe(true);
    expect(preferGateEntry(human, bot, NOW)).toBe(false);
    const newer = entry({
      headSha: "b".repeat(40),
      updatedAt: "2026-12-11T23:31:00Z",
      reviewGate: undefined,
    });
    expect(preferGateEntry(bot, newer, NOW)).toBe(true);
    expect(preferGateEntry(newer, bot, NOW)).toBe(false);
    expect(
      preferGateEntry(
        entry({ observedAt: 9 }),
        entry({ checksState: "pending", observedAt: 10 }),
        NOW,
      ),
    ).toBe(true);
  });

  it.each([
    [{ reviewDecision: "changes-requested" }, "changes-requested"],
    [{ mergeability: "conflicting" }, "merge-conflicts"],
    [{ rebaseRequired: true }, "needs-rebase"],
    [{ checksState: undefined }, "checks-unavailable"],
    [{ mergeability: "unknown" }, "merge-state-unavailable"],
    [{ checksState: "pending" }, "checks-running"],
  ] as const)("blocks %s even when Fleet reports ready", (patch, reason) => {
    expect(reviewGateQueueRow(entry(patch), NOW)).toMatchObject({ state: "blocked", reason });
  });

  it("only offers an open, clean, passing PR without a human approval", () => {
    expect(reviewGateQueueRow(entry(), NOW)).toMatchObject({ state: "ready" });
    expect(reviewGateQueueRow(entry({ checksState: "failing" }), NOW)).toMatchObject({
      state: "blocked",
      reason: "checks-failing",
    });
    expect(
      reviewGateQueueRow(
        entry({ reviewGate: { state: "approved", snapshotAt: "2026-12-11T23:00:00Z" } }),
        NOW,
      ),
    ).toMatchObject({
      state: "approved",
      reason: null,
    });
    expect(reviewGateQueueRow(entry({ isDraft: true }), NOW)).toMatchObject({
      state: "blocked",
      reason: "draft",
    });
    expect(reviewGateQueueRow(entry({ state: "closed" }), NOW)).toBeNull();
    expect(reviewGateQueueRow(entry({ reviewGate: undefined }), NOW)).toMatchObject({
      state: "blocked",
      reason: "review-gate-unavailable",
    });
    expect(
      reviewGateQueueRow(
        entry({ reviewGate: { state: "waiting", snapshotAt: "2026-12-11T23:55:00Z" } }),
        NOW,
      ),
    ).toMatchObject({ state: "waiting", reason: null });
    expect(
      reviewGateQueueRow(entry({ reviewDecision: "approved", reviewGate: undefined }), NOW),
    ).toMatchObject({
      state: "approved",
      reason: null,
    });
    expect(
      reviewGateQueueRow(
        entry({ reviewGate: { state: "ready", snapshotAt: "2026-12-12T00:01:00Z" } }),
        NOW,
      ),
    ).toMatchObject({ state: "blocked", reason: "review-gate-unavailable" });
  });

  it("rejects old, offline, missing-head, and non-GitHub candidates", () => {
    const viewers = {
      "github.com": "markwai",
      "mac github.com": "markwai",
      "git.example": "markwai",
    };
    expect(reviewGateQueueRows([entry({ host: "git.example" })], viewers, NOW)).toEqual([]);
    expect(
      reviewGateQueueRows([entry({ environmentId: "mac" })], viewers, NOW, new Set())[0]?.state,
    ).toBe("blocked");
    expect(reviewGateQueueRow(entry({ headSha: undefined }), NOW)?.state).toBe("blocked");
    expect(reviewGateQueueRow(entry(), NOW + 11 * 60_000)?.state).toBe("blocked");
  });

  it("matches authored rows against the viewer returned for the host", () => {
    expect(pullRequestIsAuthoredByViewer(entry(), { "github.com": "MARKWAI" })).toBe(true);
    expect(pullRequestIsAuthoredByViewer(entry(), { "github.com": "someone-else" })).toBe(false);
    expect(reviewGateQueueRows([entry()], { "github.com": "markwai" }, NOW)).toHaveLength(1);
    expect(
      reviewGateQueueRows(
        [{ ...entry(), environmentId: "env-1" }],
        {
          "env-1 github.com": "markwai",
        },
        NOW,
      ),
    ).toHaveLength(1);
    expect(
      reviewGateQueueRows([entry({ repository: "org/other" })], { "github.com": "markwai" }, NOW),
    ).toHaveLength(0);
  });

  it("formats linked numbers and escaped titles as pasteable rich text", () => {
    const rows = reviewGateQueueRows(
      [entry(), entry({ number: 13, checksState: "pending" })],
      { "github.com": "markwai" },
      NOW,
    );
    expect(reviewGateRequestHtml(rows)).toBe(
      '<meta charset="utf-8"><a href="https://github.com/hamminghq/signalspace/pull/12">#12</a> Improve the review flow',
    );
    expect(
      reviewGateRequestHtml([
        reviewGateQueueRow(
          entry({
            title: "Fix <gate> & checks\nnow",
          }),
          NOW,
        )!,
      ]),
    ).toBe(
      '<meta charset="utf-8"><a href="https://github.com/hamminghq/signalspace/pull/12">#12</a> Fix &lt;gate&gt; &amp; checks now',
    );
  });

  it("keeps ready rows that still match after a scoped recheck", () => {
    const first = reviewGateQueueRow(entry({ environmentId: "mbp" }), NOW)!;
    const second = reviewGateQueueRow(entry({ number: 13, environmentId: "phone" }), NOW)!;
    const fresh = new Map([
      [reviewGateQueueKey(first.entry), first],
      [reviewGateQueueKey(second.entry), { ...second, state: "blocked" as const }],
    ]);
    expect(reviewGateQueueRevalidation([first, second], fresh)).toEqual({
      ready: [first],
      changed: 1,
      failed: 0,
    });
    expect(reviewGateQueueRevalidation([first], new Map())).toEqual({
      ready: [],
      changed: 1,
      failed: 0,
    });
    const otherAuthor = reviewGateQueueRow(
      entry({
        environmentId: "mbp",
        author: { login: "other", name: null, avatarUrl: null },
      }),
      NOW,
    )!;
    expect(
      reviewGateQueueRevalidation(
        [first],
        new Map([[reviewGateQueueKey(first.entry), otherAuthor]]),
      ),
    ).toEqual({ ready: [], changed: 1, failed: 0 });
    const moved = reviewGateQueueRow(
      entry({ environmentId: "mbp", headSha: "b".repeat(40) }),
      NOW,
    )!;
    expect(
      reviewGateQueueRevalidation([first], new Map([[reviewGateQueueKey(first.entry), moved]])),
    ).toEqual({ ready: [], changed: 1, failed: 0 });
    expect(reviewGateQueueRevalidation([first, second], fresh, new Set(["phone"]))).toMatchObject({
      ready: [first],
      changed: 0,
      failed: 1,
    });
  });
});
