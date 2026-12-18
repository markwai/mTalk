import type { EnvironmentId, PodThreadDigest, ThreadId } from "@t3tools/contracts";
import { podThreadKey } from "@t3tools/shared/mtalk/pods";
import { msg, type M } from "gt-i18n";

import type { EnvironmentThreadShell } from "../state/models.ts";
import { resolveThreadListRowStatus, type ThreadListStatus } from "../state/threadStatus.ts";
import { visibleThreadPullRequests } from "../threadPullRequests.ts";
import { isPodThreadAttention, isPodThreadWorking } from "./pods.ts";

export type PodGravityTier = "near" | "mid" | "far";

export const POD_GRAVITY_STAGE = {
  width: 700,
  height: 432,
  cx: 350,
  cy: 620,
  aspect: 1.14,
  radii: {
    near: 296,
    mid: 434,
    far: 558,
  },
} as const;

export const POD_GRAVITY_MAX_SPOKES = 8;

const SPOKE_PALETTE = [
  "#0ea5e9",
  "#f59e0b",
  "#8b5cf6",
  "#10b981",
  "#ec4899",
  "#06b6d4",
  "#6366f1",
  "#64748b",
] as const;

export function podMemberKey(thread: {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
}): string {
  return podThreadKey({ environmentId: thread.environmentId, threadId: thread.id });
}

export function podGravityTier(thread: EnvironmentThreadShell): PodGravityTier {
  if (isPodThreadAttention(thread)) return "near";
  if (isPodThreadWorking(thread)) return "mid";
  return "far";
}

export function podGravityShortTitle(title: string, maxLen = 18): string {
  const cleaned = title.replace(/\s+/g, " ").trim();
  if (!cleaned) return "…";
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export function podGravityGlyph(title: string): string {
  const match = title.trim().match(/[A-Za-z0-9]/);
  return match ? match[0].toUpperCase() : "T";
}

export function podGravitySpokeAngles(count: number): readonly number[] {
  if (count <= 0) return [];
  if (count === 1) return [90];
  if (count === 2) return [114, 66];
  const minAngle = count >= 7 ? 64 : 63;
  const maxAngle = count >= 7 ? 116 : 117;
  const step = (maxAngle - minAngle) / (count - 1);
  return Array.from({ length: count }, (_, index) => maxAngle - index * step);
}

export function podGravityPositionFor(
  angleDeg: number,
  tier: PodGravityTier,
  nearStaggerIndex = 0,
): { readonly x: number; readonly y: number; readonly xPct: number; readonly yPct: number } {
  const rad = (angleDeg * Math.PI) / 180;
  const baseRadius = POD_GRAVITY_STAGE.radii[tier];
  const radius = tier === "near" && nearStaggerIndex % 2 === 1 ? baseRadius + 42 : baseRadius;
  const rawX = POD_GRAVITY_STAGE.cx + Math.cos(rad) * radius * POD_GRAVITY_STAGE.aspect;
  const rawY = POD_GRAVITY_STAGE.cy - Math.sin(rad) * radius;
  const marginX = tier === "far" ? 76 : tier === "mid" ? 84 : 126;
  const x = Math.max(marginX, Math.min(POD_GRAVITY_STAGE.width - marginX, rawX));
  const y = Math.max(36, Math.min(POD_GRAVITY_STAGE.height - 56, rawY));
  return {
    x,
    y,
    xPct: (x / POD_GRAVITY_STAGE.width) * 100,
    yPct: (y / POD_GRAVITY_STAGE.height) * 100,
  };
}

export interface PodGravityNode {
  readonly thread: EnvironmentThreadShell;
  readonly key: string;
  readonly spokeIndex: number;
  readonly spokeNumber: number;
  readonly angleDeg: number;
  readonly tier: PodGravityTier;
  readonly status: ThreadListStatus;
  readonly x: number;
  readonly y: number;
  readonly xPct: number;
  readonly yPct: number;
  readonly nearPos: { readonly xPct: number; readonly yPct: number };
  readonly color: string;
  readonly shortTitle: string;
  readonly glyph: string;
}

export interface PodGravityLayout {
  readonly nodes: readonly PodGravityNode[];
  readonly overflowMembers: readonly EnvironmentThreadShell[];
  readonly counts: { readonly near: number; readonly mid: number; readonly far: number };
}

/**
 * Assigns up to 8 member threads stable spokes across the amphitheater fan (prioritizing near/mid
 * threads when a Pod exceeds 8 members); remaining threads go into `overflowMembers`.
 */
export function computePodGravityLayout(
  members: readonly EnvironmentThreadShell[],
): PodGravityLayout {
  let nearCount = 0;
  let midCount = 0;
  let farCount = 0;
  const tiered = members.map((thread) => {
    const tier = podGravityTier(thread);
    if (tier === "near") nearCount += 1;
    else if (tier === "mid") midCount += 1;
    else farCount += 1;
    return { thread, tier, status: resolveThreadListRowStatus(thread) };
  });

  let visible = tiered;
  let overflowMembers: EnvironmentThreadShell[] = [];
  if (tiered.length > POD_GRAVITY_MAX_SPOKES) {
    const priority = { near: 0, mid: 1, far: 2 } as const;
    const ranked = tiered
      .slice()
      .sort(
        (a, b) =>
          priority[a.tier] - priority[b.tier] ||
          b.thread.updatedAt.localeCompare(a.thread.updatedAt) ||
          a.thread.id.localeCompare(b.thread.id),
      );
    visible = ranked.slice(0, POD_GRAVITY_MAX_SPOKES);
    overflowMembers = ranked.slice(POD_GRAVITY_MAX_SPOKES).map((item) => item.thread);
  }

  // Sort visible threads stably by creation time + id so each thread keeps its spoke across flips.
  const stableVisible = visible
    .slice()
    .sort(
      (a, b) =>
        a.thread.createdAt.localeCompare(b.thread.createdAt) ||
        a.thread.id.localeCompare(b.thread.id) ||
        a.thread.environmentId.localeCompare(b.thread.environmentId),
    );

  const angles = podGravitySpokeAngles(stableVisible.length);
  const nearTotal = stableVisible.filter((item) => item.tier === "near").length;
  let seenNear = 0;

  const nodes: PodGravityNode[] = stableVisible.map((item, spokeIndex) => {
    const angleDeg = angles[spokeIndex] ?? 90;
    const stagger = item.tier === "near" && nearTotal > 2 ? seenNear++ : 0;
    const pos = podGravityPositionFor(angleDeg, item.tier, stagger);
    const nearPos = podGravityPositionFor(angleDeg, "near", 0);
    return {
      thread: item.thread,
      key: podMemberKey(item.thread),
      spokeIndex,
      spokeNumber: spokeIndex + 1,
      angleDeg,
      tier: item.tier,
      status: item.status,
      x: pos.x,
      y: pos.y,
      xPct: pos.xPct,
      yPct: pos.yPct,
      nearPos: { xPct: nearPos.xPct, yPct: nearPos.yPct },
      color: SPOKE_PALETTE[spokeIndex % SPOKE_PALETTE.length]!,
      shortTitle: podGravityShortTitle(item.thread.title),
      glyph: podGravityGlyph(item.thread.title),
    };
  });

  return {
    nodes,
    overflowMembers,
    counts: { near: nearCount, mid: midCount, far: farCount },
  };
}

/**
 * Stable digest fetch signature omitting `updatedAt` so streaming ticks never re-query SQLite.
 */
export function buildPodDigestFetchSignature(
  members: readonly EnvironmentThreadShell[],
  connectedIds: readonly EnvironmentId[],
): string {
  const connected = new Set(connectedIds);
  return members
    .filter((member) => connected.has(member.environmentId))
    .map((member) =>
      JSON.stringify([
        member.environmentId,
        member.id,
        member.latestRun?.runId ?? "",
        member.latestRun?.status ?? "",
        member.latestRun?.completedAt ?? "",
        member.latestRun?.assistantMessageId ?? "",
      ]),
    )
    .slice()
    .sort()
    .join("\n");
}

export function groupPodDigestTargetsFromSignature(
  signature: string,
): Map<EnvironmentId, ThreadId[]> {
  const byEnv = new Map<EnvironmentId, ThreadId[]>();
  if (!signature) return byEnv;
  for (const line of signature.split("\n")) {
    const [environmentId, threadId] = JSON.parse(line) as [EnvironmentId, ThreadId];
    const list = byEnv.get(environmentId) ?? [];
    list.push(threadId);
    byEnv.set(environmentId, list);
  }
  return byEnv;
}

/**
 * Merges successful host digest batches into the existing cache while preserving digests from
 * hosts whose batch transiently failed and pruning threads that left the Pod.
 */
export function mergePodDigestCache(
  previous: ReadonlyMap<string, PodThreadDigest>,
  batches: readonly {
    readonly environmentId: EnvironmentId;
    readonly ok: boolean;
    readonly digests: readonly PodThreadDigest[];
  }[],
  activeMemberKeys: ReadonlySet<string>,
): Map<string, PodThreadDigest> {
  const next = new Map<string, PodThreadDigest>();
  const replacedEnvs = new Set(
    batches.filter((batch) => batch.ok).map((batch) => batch.environmentId),
  );
  for (const [key, digest] of previous) {
    if (!activeMemberKeys.has(key)) continue;
    if (replacedEnvs.has(digest.environmentId)) continue;
    next.set(key, digest);
  }
  for (const batch of batches) {
    if (!batch.ok) continue;
    for (const digest of batch.digests) {
      const key = podThreadKey(digest);
      if (activeMemberKeys.has(key)) next.set(key, digest);
    }
  }
  return next;
}

export type PodComposerRoutePrediction =
  | { readonly kind: "auto" }
  | { readonly kind: "pod" }
  | { readonly kind: "new" }
  | {
      readonly kind: "thread";
      readonly thread: EnvironmentThreadShell;
      readonly pinned: boolean;
    };

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "about",
  "your",
  "have",
  "just",
  "now",
  "then",
  "when",
  "what",
  "where",
  "which",
  "how",
  "can",
  "could",
  "should",
  "would",
  "please",
  "also",
  "need",
  "make",
  "check",
  "look",
  "update",
  "fix",
  "add",
  "use",
  "get",
  "are",
  "was",
  "were",
  "been",
  "not",
  "all",
  "out",
  "our",
  "but",
  "you",
]);

const CROSS_POD_RE =
  /^(?:what(?:'s| is)\s+(?:blocking|left|next|pending|happening|going on|the status)|summarize|summary|status\s+across|across\s+(?:all|the\s+pod)|how\s+are\s+(?:all|the)\s+threads|pod\s+(?:status|summary|overview)|give\s+me\s+(?:a\s+)?(?:status|summary|overview))\b/i;

const SHORT_ACK_RE =
  /^(?:yes|yeah|yep|no|nope|ok|okay|sure|lgtm|continue|go ahead|thanks|thx)[.!?]*$/i;

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9.#_-]+/u)
    .map((token) => token.replace(/^[._-]+|[._-]+$/g, ""))
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token));
}

function extractPrNumbers(text: string): Set<number> {
  const nums = new Set<number>();
  for (const match of text.matchAll(/(?:#|\bpr\s*#?)(\d{1,7})\b/gi)) {
    const parsed = Number(match[1]);
    if (Number.isInteger(parsed)) nums.add(parsed);
  }
  return nums;
}

export function predictPodComposerRoute(input: {
  readonly text: string;
  readonly selectedThreadKey: string | null;
  readonly members: readonly EnvironmentThreadShell[];
  readonly digestsByKey: ReadonlyMap<string, PodThreadDigest>;
}): PodComposerRoutePrediction {
  if (input.selectedThreadKey) {
    const selected = input.members.find(
      (member) => podMemberKey(member) === input.selectedThreadKey,
    );
    if (selected) {
      return { kind: "thread", thread: selected, pinned: true };
    }
  }

  const trimmed = input.text.trim();
  if (!trimmed) return { kind: "auto" };

  // Slash commands belong to the host composer, never auto-routed as a new thread.
  if (trimmed.startsWith("/")) return { kind: "pod" };

  const queryTokens = Array.from(new Set(tokenize(trimmed)));
  const queryPrs = extractPrNumbers(trimmed);
  const lowerQuery = trimmed.toLowerCase();

  let best: { readonly thread: EnvironmentThreadShell; readonly score: number } | null = null;
  let runnerUpScore = 0;

  for (const member of input.members) {
    const key = podMemberKey(member);
    const digest = input.digestsByKey.get(key);
    const isSettled = member.settledAt != null;
    const prs = visibleThreadPullRequests(member.pullRequests);

    let score = 0;
    let exactPrMatch = false;
    for (const pr of prs) {
      if (queryPrs.has(pr.number)) {
        score += 10;
        exactPrMatch = true;
      }
    }

    if (isSettled && !exactPrMatch) continue;

    if (
      member.branch &&
      member.branch.length >= 4 &&
      lowerQuery.includes(member.branch.toLowerCase())
    ) {
      score += 6;
    }

    const titleTokens = new Set(tokenize(member.title));
    const digestTokens = new Set(
      tokenize(
        [
          digest?.firstUser ?? "",
          digest?.lastUser ?? "",
          digest?.lastAssistant ?? "",
          ...prs.map((pr) => pr.snapshot?.title ?? ""),
        ].join(" "),
      ),
    );

    let titleHits = 0;
    let digestHits = 0;
    for (const token of queryTokens) {
      if (titleTokens.has(token)) {
        titleHits += 1;
      } else if (digestTokens.has(token)) {
        digestHits += 1;
      }
    }

    score += titleHits * 3 + Math.min(digestHits, 4) * 1.25;
    if (score > 0 && podGravityTier(member) !== "far") {
      score += 0.5;
    }

    if (score > (best?.score ?? 0)) {
      runnerUpScore = best?.score ?? 0;
      best = { thread: member, score };
    } else if (score > runnerUpScore) {
      runnerUpScore = score;
    }
  }

  if ((CROSS_POD_RE.test(trimmed) || SHORT_ACK_RE.test(trimmed)) && (!best || best.score < 8)) {
    return { kind: "pod" };
  }

  if (best && best.score >= 3 && (best.score >= 6 || best.score - runnerUpScore >= 1.5)) {
    return { kind: "thread", thread: best.thread, pinned: false };
  }

  return { kind: "new" };
}

function cleanSnippet(raw: string | null | undefined, maxLen = 180): string {
  if (!raw) return "";
  const flat = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return "";
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen - 1).trimEnd()}…`;
}

export function formatPodStatusLabel(
  status: ThreadListStatus,
  tier: PodGravityTier,
  settled: boolean,
  resolve: M,
): string {
  if (status === "approval") return resolve(msg`Approval needed`);
  if (status === "input" || status === "action" || status === "request") {
    return resolve(msg`Needs input`);
  }
  if (status === "failed") return resolve(msg`Failed`);
  if (status === "limited") return resolve(msg`Usage limited`);
  if (tier === "near") return resolve(msg`Done · unread`);
  if (tier === "mid") return resolve(msg`Working`);
  return settled ? resolve(msg`Settled`) : resolve(msg`Caught up`);
}

export interface PodThreadBriefData {
  readonly about: string;
  readonly latest: string;
  readonly next: string;
  readonly status: ThreadListStatus;
  readonly statusLabel: string;
  readonly tier: PodGravityTier;
  readonly updatedAt: string;
  readonly runningSubagents: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
  }>;
}

export function buildPodThreadBrief(input: {
  readonly thread: EnvironmentThreadShell;
  readonly digest: PodThreadDigest | undefined;
  readonly resolve: M;
}): PodThreadBriefData {
  const { thread, digest, resolve } = input;
  const status = resolveThreadListRowStatus(thread);
  const tier = podGravityTier(thread);
  const runningSubagents = thread.pendingBackgroundTasks.map((task, index) => {
    const childId = "childThreadId" in task ? task.childThreadId : undefined;
    return {
      id: String(task.itemId ?? childId ?? task.command ?? `${task.kind}-${index}`),
      label: task.description?.trim() || task.command?.trim() || task.kind,
    };
  });

  const firstUser = cleanSnippet(digest?.firstUser, 140);
  const prs = visibleThreadPullRequests(thread.pullRequests);
  const about =
    firstUser ||
    (prs[0]
      ? `${thread.title} (#${prs[0].number})`
      : thread.branch
        ? `${thread.title} (${thread.branch})`
        : thread.title);

  const lastAssistant = cleanSnippet(digest?.lastAssistant, 200);
  const lastError = cleanSnippet(thread.runtime?.lastError, 180);
  const latest =
    (status === "failed" || status === "limited") && lastError
      ? lastError
      : lastAssistant ||
        (runningSubagents[0]
          ? resolve(msg`Running: ${{ task: runningSubagents[0].label }}`)
          : cleanSnippet(digest?.lastUser, 160) ||
            (tier === "mid"
              ? resolve(msg`Working on the current turn…`)
              : thread.settledAt != null
                ? resolve(msg`Marked settled.`)
                : resolve(msg`Ready for follow-up.`)));

  let next: string;
  if (status === "approval") {
    next = resolve(msg`Approve or deny the pending tool request to resume this thread.`);
  } else if (status === "input" || status === "action" || status === "request") {
    next = resolve(msg`Answer the pending prompt so the agent can continue.`);
  } else if (status === "failed") {
    next = resolve(msg`Inspect the error and reply or retry.`);
  } else if (status === "limited") {
    next = resolve(msg`Wait for usage limit reset or switch model to continue.`);
  } else if (tier === "near") {
    next = resolve(msg`Review the finished update and reply here or mark read.`);
  } else if (tier === "mid") {
    next =
      runningSubagents.length > 0
        ? resolve(msg`Waiting on ${{ count: runningSubagents.length }} running subagents.`)
        : resolve(msg`Agent is actively working. Steer here anytime.`);
  } else if (thread.settledAt != null) {
    next = resolve(msg`Settled. Stays quiet unless you reply.`);
  } else {
    next = resolve(msg`Caught up. Reply here anytime to continue this thread.`);
  }

  return {
    about,
    latest,
    next,
    status,
    statusLabel: formatPodStatusLabel(status, tier, thread.settledAt != null, resolve),
    tier,
    updatedAt: digest?.lastAssistantAt ?? thread.updatedAt,
    runningSubagents,
  };
}

export interface PodBriefData {
  readonly summary: string;
  readonly latestItems: ReadonlyArray<{
    readonly key: string;
    readonly shortTitle: string;
    readonly snippet: string;
  }>;
  readonly nextItems: ReadonlyArray<{
    readonly key: string;
    readonly thread: EnvironmentThreadShell;
    readonly shortTitle: string;
    readonly spokeNumber: number | null;
    readonly status: ThreadListStatus;
    readonly summary: string;
  }>;
}

export function buildPodBrief(input: {
  readonly groupName: string;
  readonly layout: PodGravityLayout;
  readonly digestsByKey: ReadonlyMap<string, PodThreadDigest>;
  readonly resolve: M;
}): PodBriefData {
  const { groupName, layout, digestsByKey, resolve } = input;
  const totalMembers = layout.nodes.length + layout.overflowMembers.length;

  const summary =
    totalMembers === 0
      ? resolve(
          msg`${{ pod: groupName }} has no active threads yet. Send a message below to launch the first one.`,
        )
      : resolve(
          msg`${{ total: totalMembers }} threads in ${{ pod: groupName }}: ${{ near: layout.counts.near }} need you, ${{ mid: layout.counts.mid }} working, ${{ far: layout.counts.far }} quiet.`,
        );

  const allEntries: ReadonlyArray<{
    readonly thread: EnvironmentThreadShell;
    readonly key: string;
    readonly shortTitle: string;
    readonly tier: PodGravityTier;
    readonly status: ThreadListStatus;
    readonly spokeNumber: number | null;
  }> = [
    ...layout.nodes.map((node) => ({
      thread: node.thread,
      key: node.key,
      shortTitle: node.shortTitle,
      tier: node.tier,
      status: node.status,
      spokeNumber: node.spokeNumber,
    })),
    ...layout.overflowMembers.map((thread) => ({
      thread,
      key: podMemberKey(thread),
      shortTitle: podGravityShortTitle(thread.title),
      tier: podGravityTier(thread),
      status: resolveThreadListRowStatus(thread),
      spokeNumber: null,
    })),
  ];

  const priority = { near: 0, mid: 1, far: 2 } as const;
  const orderedForLatest = allEntries
    .slice()
    .sort(
      (a, b) =>
        priority[a.tier] - priority[b.tier] || b.thread.updatedAt.localeCompare(a.thread.updatedAt),
    );

  const latestItems = orderedForLatest.slice(0, 3).map((entry) => {
    const brief = buildPodThreadBrief({
      thread: entry.thread,
      digest: digestsByKey.get(entry.key),
      resolve,
    });
    return {
      key: entry.key,
      shortTitle: entry.shortTitle,
      snippet: cleanSnippet(brief.latest, 96),
    };
  });

  const attentionRank = (status: ThreadListStatus): number => {
    if (status === "approval") return 0;
    if (status === "input" || status === "action" || status === "request") return 1;
    if (status === "failed" || status === "limited") return 2;
    return 3;
  };

  const nextItems = allEntries
    .filter((entry) => entry.tier === "near")
    .sort(
      (a, b) =>
        attentionRank(a.status) - attentionRank(b.status) ||
        b.thread.updatedAt.localeCompare(a.thread.updatedAt),
    )
    .map((entry) => ({
      key: entry.key,
      thread: entry.thread,
      shortTitle: entry.shortTitle,
      spokeNumber: entry.spokeNumber,
      status: entry.status,
      summary: formatPodStatusLabel(
        entry.status,
        entry.tier,
        entry.thread.settledAt != null,
        resolve,
      ),
    }));

  return { summary, latestItems, nextItems };
}
