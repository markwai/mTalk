import type { PodThreadDigest } from "@t3tools/contracts";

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

export function podGravityThreadKey(thread: {
  readonly environmentId: string;
  readonly id: string;
}): string {
  return `${thread.environmentId}:${thread.id}`;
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
  const minAngle = count >= 7 ? 60 : 63;
  const maxAngle = count >= 7 ? 120 : 117;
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
  const x = POD_GRAVITY_STAGE.cx + Math.cos(rad) * radius * POD_GRAVITY_STAGE.aspect;
  const y = POD_GRAVITY_STAGE.cy - Math.sin(rad) * radius;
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
  readonly overflowFar: readonly EnvironmentThreadShell[];
  readonly counts: { readonly near: number; readonly mid: number; readonly far: number };
}

/**
 * Assigns each member thread a stable spoke across the amphitheater fan.
 * Up to 8 live threads get spokes (prioritizing near/mid threads if more than 8 exist);
 * extra quiet threads collapse into `overflowFar`.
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

  // Choose which threads get visible spokes when there are more than POD_GRAVITY_MAX_SPOKES.
  let visible = tiered;
  let overflowFar: EnvironmentThreadShell[] = [];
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
    overflowFar = ranked.slice(POD_GRAVITY_MAX_SPOKES).map((item) => item.thread);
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

  // Place the two most urgent near threads on outer spokes when <=2 near threads exist so capsules sit wide apart.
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
      key: podGravityThreadKey(item.thread),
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
    overflowFar,
    counts: { near: nearCount, mid: midCount, far: farCount },
  };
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

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9.#_-]+/u)
    .map((token) => token.replace(/^[._-]+|[._-]+$/g, ""))
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token));
}

function extractPrNumbers(text: string): Set<number> {
  const nums = new Set<number>();
  for (const match of text.matchAll(/(?:#|\bpr\s*#?)(\d{2,7})\b/gi)) {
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
      (member) => podGravityThreadKey(member) === input.selectedThreadKey,
    );
    if (selected) {
      return { kind: "thread", thread: selected, pinned: true };
    }
  }

  const trimmed = input.text.trim();
  if (!trimmed) return { kind: "auto" };

  const queryTokens = Array.from(new Set(tokenize(trimmed)));
  const queryPrs = extractPrNumbers(trimmed);
  const lowerQuery = trimmed.toLowerCase();

  let best: { readonly thread: EnvironmentThreadShell; readonly score: number } | null = null;
  let runnerUpScore = 0;

  for (const member of input.members) {
    const key = podGravityThreadKey(member);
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

    // Settled threads don't get auto-routed unless the user explicitly cited their PR number.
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

  if (CROSS_POD_RE.test(trimmed) && (!best || best.score < 8)) {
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

export interface PodThreadBriefData {
  readonly about: string;
  readonly latest: string;
  readonly next: string;
  readonly status: ThreadListStatus;
  readonly tier: PodGravityTier;
  readonly runningSubagents: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
  }>;
}

export function buildPodThreadBrief(input: {
  readonly thread: EnvironmentThreadShell;
  readonly digest: PodThreadDigest | undefined;
}): PodThreadBriefData {
  const { thread, digest } = input;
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
      ? `${thread.title} (PR #${prs[0].number})`
      : thread.branch
        ? `${thread.title} on ${thread.branch}`
        : thread.title);

  const lastAssistant = cleanSnippet(digest?.lastAssistant, 200);
  const lastError = cleanSnippet(thread.runtime?.lastError, 180);
  const latest =
    (status === "failed" || status === "limited") && lastError
      ? lastError
      : lastAssistant ||
        (runningSubagents[0]
          ? `Running: ${runningSubagents[0].label}`
          : cleanSnippet(digest?.lastUser, 160) ||
            (status === "working" || status === "preparing" || status === "waiting"
              ? "Working on the current turn…"
              : thread.settledAt != null
                ? "Marked settled."
                : "Ready for follow-up."));

  let next: string;
  if (status === "approval") {
    next = "Approve or deny the pending tool request to resume this thread.";
  } else if (status === "input" || status === "action" || status === "request") {
    next = "Answer the pending prompt so the agent can continue.";
  } else if (status === "failed") {
    next = "Inspect the error and reply or retry.";
  } else if (status === "limited") {
    next = "Wait for usage limit reset or switch model to continue.";
  } else if (tier === "near") {
    next = "Review the finished update and reply here or mark read.";
  } else if (tier === "mid") {
    next =
      runningSubagents.length > 0
        ? `Waiting on ${runningSubagents.length} running subagent${runningSubagents.length === 1 ? "" : "s"}.`
        : "Agent is actively working. Steer here anytime.";
  } else if (thread.settledAt != null) {
    next = "Settled. Stays quiet unless you reply.";
  } else {
    next = "Caught up. Reply here anytime to continue this thread.";
  }

  return { about, latest, next, status, tier, runningSubagents };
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
}): PodBriefData {
  const { groupName, layout, digestsByKey } = input;
  const allNodes = layout.nodes;
  const totalMembers = allNodes.length + layout.overflowFar.length;

  const summary =
    totalMembers === 0
      ? `${groupName} has no active threads yet. Send a message below to launch the first one.`
      : `${totalMembers} thread${totalMembers === 1 ? "" : "s"} in ${groupName}: ${layout.counts.near} need${layout.counts.near === 1 ? "s" : ""} you, ${layout.counts.mid} working, ${layout.counts.far} quiet.`;

  const priority = { near: 0, mid: 1, far: 2 } as const;
  const orderedForLatest = allNodes
    .slice()
    .sort(
      (a, b) =>
        priority[a.tier] - priority[b.tier] || b.thread.updatedAt.localeCompare(a.thread.updatedAt),
    );

  const latestItems = orderedForLatest.slice(0, 3).map((node) => {
    const brief = buildPodThreadBrief({
      thread: node.thread,
      digest: digestsByKey.get(node.key),
    });
    return {
      key: node.key,
      shortTitle: node.shortTitle,
      snippet: cleanSnippet(brief.latest, 96),
    };
  });

  const attentionRank = (status: ThreadListStatus): number => {
    if (status === "approval") return 0;
    if (status === "input" || status === "action" || status === "request") return 1;
    if (status === "failed" || status === "limited") return 2;
    return 3;
  };

  const nextItems = allNodes
    .filter((node) => node.tier === "near")
    .sort(
      (a, b) =>
        attentionRank(a.status) - attentionRank(b.status) ||
        b.thread.updatedAt.localeCompare(a.thread.updatedAt),
    )
    .map((node) => {
      const actionText =
        node.status === "approval"
          ? "Approval needed"
          : node.status === "input" || node.status === "action" || node.status === "request"
            ? "Needs input"
            : node.status === "failed"
              ? "Failed, inspect"
              : node.status === "limited"
                ? "Usage limited"
                : "Done · unread";
      return {
        key: node.key,
        thread: node.thread,
        shortTitle: node.shortTitle,
        spokeNumber: node.spokeNumber,
        status: node.status,
        summary: actionText,
      };
    });

  return { summary, latestItems, nextItems };
}
