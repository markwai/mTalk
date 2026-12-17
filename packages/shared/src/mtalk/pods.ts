import {
  ProjectIconColor,
  type PodCandidateThread,
  type PodRulePlacement,
  type ThreadGroup,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";

export const POD_ORCHESTRATOR_ID_PREFIX = "pod-orch:";

export function isPodOrchestratorThread(thread: { readonly id?: string | undefined }): boolean {
  return Boolean(thread.id?.startsWith(POD_ORCHESTRATOR_ID_PREFIX));
}

/**
 * True only when the thread still leads its active Pod. If a Pod is dissolved (`group == null`),
 * the thread surfaces as a normal settled/active thread so its conversation history stays reachable.
 */
export function isActivePodOrchestrator(thread: {
  readonly id?: string | undefined;
  readonly group?: { readonly id: string } | null | undefined;
}): boolean {
  return thread.group != null && isPodOrchestratorThread(thread);
}

/**
 * Filters active Pod orchestrator rows out of the Pods tab when their Pod has at least one visible
 * member thread (they live on the Pod heading instead). On the Threads tab—or if a Pod has no
 * visible members left—the orchestrator stays visible so no conversation can ever become orphaned.
 */
export function filterThreadsForPodsView<
  T extends {
    readonly id?: string | undefined;
    readonly archivedAt?: string | null | undefined;
    readonly deletedAt?: string | null | undefined;
    readonly group?: { readonly id: string } | null | undefined;
  },
>(threads: ReadonlyArray<T>, showingPods: boolean): ReadonlyArray<T> {
  if (!showingPods) return threads;
  const groupsWithMembers = new Set<string>();
  for (const thread of threads) {
    if (thread.archivedAt != null || thread.deletedAt != null) continue;
    if (thread.group?.id && !isPodOrchestratorThread(thread)) {
      groupsWithMembers.add(thread.group.id);
    }
  }
  return threads.filter(
    (thread) =>
      !(
        isActivePodOrchestrator(thread) &&
        thread.group?.id &&
        groupsWithMembers.has(thread.group.id)
      ),
  );
}

export function podOrchestratorGroupId(thread: {
  readonly id?: string | undefined;
  readonly group?: { readonly id: string } | null | undefined;
}): string | null {
  if (thread.group?.id) return thread.group.id;
  if (thread.id?.startsWith(POD_ORCHESTRATOR_ID_PREFIX)) {
    const rest = thread.id.slice(POD_ORCHESTRATOR_ID_PREFIX.length).trim();
    const id = rest.split(":")[0]?.trim() ?? "";
    if (id.length > 0) return id;
  }
  return null;
}

export function podOrchestratorThreadId(groupId: string, suffix?: string): string {
  return suffix
    ? `${POD_ORCHESTRATOR_ID_PREFIX}${groupId}:${suffix}`
    : `${POD_ORCHESTRATOR_ID_PREFIX}${groupId}`;
}

export function findPodOrchestrator<
  T extends {
    readonly id: string;
    readonly updatedAt?: string;
    readonly archivedAt?: string | null;
    readonly deletedAt?: string | null;
    readonly group?: { readonly id: string } | null | undefined;
    readonly tags?: ReadonlyArray<string> | undefined;
  },
>(threads: ReadonlyArray<T>, groupId: string): T | null {
  let match: T | null = null;
  for (const thread of threads) {
    if (thread.archivedAt != null || thread.deletedAt != null) continue;
    if (thread.group?.id !== groupId) continue;
    if (!isPodOrchestratorThread(thread)) continue;
    if (!match || (thread.updatedAt ?? "") > (match.updatedAt ?? "")) {
      match = thread;
    }
  }
  return match;
}

export function podThreadKey(ref: {
  readonly environmentId: string;
  readonly threadId: string;
}): string {
  return `${ref.environmentId}:${ref.threadId}`;
}

export function podPrKey(pr: {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}): string {
  return `${pr.host}/${pr.repository}#${pr.number}`.toLowerCase();
}

export function visiblePodPrs(
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
): ReadonlyArray<ThreadPullRequestLink> {
  return pullRequests.filter((pr) => pr.source !== "stack-dismissed");
}

const DEFAULT_BRANCHES = new Set([
  "main",
  "master",
  "trunk",
  "develop",
  "dev",
  "staging",
  "release",
  "production",
  "prod",
]);

function isDefaultBranch(branch: string | null, defaultBranch: string | null): boolean {
  if (!branch) return true;
  const trimmed = branch.trim();
  if (!trimmed) return true;
  if (defaultBranch && trimmed === defaultBranch) return true;
  return DEFAULT_BRANCHES.has(trimmed);
}

function ownedPr(pr: ThreadPullRequestLink, accounts: ReadonlySet<string>): boolean {
  if (pr.source === "created") return true;
  const author = pr.snapshot?.author?.login?.toLowerCase();
  if (!author) return false;
  return accounts.has(author) || accounts.has(`${pr.host.toLowerCase()}/${author}`);
}

function shareablePrKeys(
  thread: PodCandidateThread,
  accounts: ReadonlySet<string>,
): ReadonlyArray<string> {
  const prs = visiblePodPrs(thread.pullRequests).filter((pr) => ownedPr(pr, accounts));
  if (prs.length === 0) return [];
  // Threads referencing >2 PRs are usually digests or multi-PR trackers; only bridge on head branch.
  if (prs.length > 2) {
    const matchingHead = prs.filter(
      (pr) => thread.branch != null && pr.snapshot?.headBranch === thread.branch,
    );
    return matchingHead.map(podPrKey);
  }
  return prs.map(podPrKey);
}

export const POD_LUCIDE_ICONS = [
  "rocket",
  "sparkles",
  "layers",
  "wrench",
  "bug",
  "shield",
  "database",
  "globe",
  "terminal",
  "smartphone",
  "cpu",
  "git-branch",
  "palette",
  "zap",
  "search",
  "lock",
  "package",
  "flask-conical",
  "compass",
  "message-square",
  "bot",
  "cloud",
  "file-code",
  "activity",
  "bell",
  "bookmark",
  "credit-card",
  "users",
  "folder-git-2",
  "workflow",
] as const;

const VALID_COLORS = new Set<string>(ProjectIconColor.literals);
const LUCIDE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function sanitizePodIcon(
  name: string | undefined,
  color: string | undefined,
  usedColors: ReadonlySet<string>,
): NonNullable<ThreadGroup["icon"]> {
  const safeName =
    name && name.length <= 64 && LUCIDE_SLUG_RE.test(name.trim().toLowerCase())
      ? name.trim().toLowerCase()
      : "layers";
  const normalizedColor = color?.trim().toLowerCase();
  const safeColor = (
    normalizedColor && VALID_COLORS.has(normalizedColor)
      ? normalizedColor
      : (ProjectIconColor.literals.find((c) => c !== "gray" && !usedColors.has(c)) ?? "blue")
  ) as ProjectIconColor;
  return { kind: "lucide", name: safeName, color: safeColor };
}

export function sanitizePodName(
  raw: string,
  existing: ReadonlyArray<ThreadGroup>,
): {
  readonly existingGroup: ThreadGroup | null;
  readonly name: string | null;
} {
  const cleaned = raw
    .replace(/[\p{Cc}/\\?#%]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return { existingGroup: null, name: null };
  const matched = existing.find((g) => g.name.toLowerCase() === cleaned.toLowerCase());
  if (matched) return { existingGroup: matched, name: matched.name };
  if (cleaned.length > 48) return { existingGroup: null, name: cleaned.slice(0, 48).trim() };
  return { existingGroup: null, name: cleaned };
}

export const POD_SETTLED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function isPodAutoGroupEligible(thread: PodCandidateThread, nowMs: number): boolean {
  if (thread.group != null) return false;
  if (thread.excluded || thread.scheduled || thread.isOrchestrator) return false;
  if (thread.messageCount < 1 || !thread.finished) return false;
  if (thread.settledAt) {
    const settledMs = Date.parse(thread.settledAt);
    if (!Number.isFinite(settledMs) || nowMs - settledMs > POD_SETTLED_WINDOW_MS) return false;
  }
  return true;
}

/**
 * Deterministic Tier-1 rule matching ($0): joins ungrouped eligible threads to an existing Pod
 * via shared owned PR or shared repo + non-default branch/worktree. Never merges or moves Pods.
 */
export function computeRulePodPlacements(input: {
  readonly threads: ReadonlyArray<PodCandidateThread>;
  readonly accounts: ReadonlyArray<string>;
  readonly optedOutKeys: ReadonlySet<string>;
  readonly nowMs: number;
}): ReadonlyArray<PodRulePlacement> {
  const accounts = new Set(input.accounts.map((a) => a.toLowerCase()));
  const groupByPr = new Map<string, ThreadGroup>();
  const groupByBranch = new Map<string, ThreadGroup>();
  const groupByWorktree = new Map<string, ThreadGroup>();

  // Index existing grouped threads (newest updatedAt first so active group wins any tie).
  const grouped = input.threads
    .filter((t) => t.group != null && !t.excluded)
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  for (const thread of grouped) {
    const group = thread.group!;
    for (const key of shareablePrKeys(thread, accounts)) {
      if (!groupByPr.has(key)) groupByPr.set(key, group);
    }
    if (thread.repository && !isDefaultBranch(thread.branch, thread.defaultBranch)) {
      const branchKey = `${thread.repository.toLowerCase()}::${thread.branch}`;
      if (!groupByBranch.has(branchKey)) groupByBranch.set(branchKey, group);
    }
    if (thread.worktreePath) {
      const wtKey = `${thread.environmentId}::${thread.worktreePath}`;
      if (!groupByWorktree.has(wtKey)) groupByWorktree.set(wtKey, group);
    }
  }

  const placements: PodRulePlacement[] = [];
  for (const thread of input.threads) {
    const key = podThreadKey(thread);
    if (input.optedOutKeys.has(key)) continue;
    if (!isPodAutoGroupEligible(thread, input.nowMs)) continue;

    let matched: { group: ThreadGroup; rule: "pr" | "branch" } | null = null;
    for (const prKey of shareablePrKeys(thread, accounts)) {
      const group = groupByPr.get(prKey);
      if (group) {
        matched = { group, rule: "pr" };
        break;
      }
    }
    if (!matched && thread.worktreePath) {
      const group = groupByWorktree.get(`${thread.environmentId}::${thread.worktreePath}`);
      if (group) matched = { group, rule: "branch" };
    }
    if (!matched && thread.repository && !isDefaultBranch(thread.branch, thread.defaultBranch)) {
      const group = groupByBranch.get(`${thread.repository.toLowerCase()}::${thread.branch}`);
      if (group) matched = { group, rule: "branch" };
    }

    if (matched) {
      placements.push({
        environmentId: thread.environmentId,
        threadId: thread.threadId,
        group: matched.group,
        source: "rule",
        rule: matched.rule,
      });
    }
  }
  return placements;
}
