import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildPodThreadBrief,
  POD_GRAVITY_STAGE,
  podGravityShortTitle,
  podGravityTier,
  podMemberKey,
  type PodGravityNode,
} from "@t3tools/client-runtime/velo/podGravity";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpRightIcon,
  CheckIcon,
  LayersIcon,
  MessageSquareIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ApprovalText } from "../../components/chat/ApprovalText";
import { ComposerPendingApprovalActions } from "../../components/chat/ComposerPendingApprovalActions";
import { ThreadGroupIcon } from "../../components/ProjectFavicon";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { PodNotificationCountBadge } from "./PodNotificationBadge";
import { usePodLiveRoutePrediction, type PodGravityController } from "./usePodGravityController";

export function formatShortAge(iso: string, nowLabel: string): string {
  const diffMs = Math.max(0, Date.now() - Date.parse(iso));
  if (!Number.isFinite(diffMs)) return "";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return nowLabel;
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export function shortHostLabel(label: string | undefined): string | null {
  if (!label) return null;
  const trimmed = label.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 10) return trimmed;
  const words = trimmed.split(/\s+/);
  if (words.length >= 2) {
    const initials = words.map((w) => w[0]?.toUpperCase() ?? "").join("");
    if (initials.length >= 2 && initials.length <= 5) return initials;
  }
  return `${trimmed.slice(0, 9)}…`;
}

export function PodMemberInlineApprovals({
  threadRef,
  compact = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [respondingId, setRespondingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const approvals = pending?.approvals ?? [];
  if (approvals.length === 0) return null;
  const first = approvals[0]!;

  return (
    <div className="flex flex-col gap-1.5" onClick={(event) => event.stopPropagation()}>
      {!compact && first.detail ? (
        <div className="rounded-md border border-border/70 bg-secondary/50 px-2 py-1 text-2xs">
          <ApprovalText text={first.detail} />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <ComposerPendingApprovalActions
          environmentId={threadRef.environmentId}
          requestId={first.requestId}
          isResponding={respondingId === first.requestId}
          canRespond={first.responseCapability === "live"}
          disabled={!canRespond}
          options={first.options}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || respondingId !== null) return;
            setRespondingId(requestId);
            setError(null);
            const result = await respond({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId, requestId, decision },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setError(
                failure instanceof Error
                  ? failure.message
                  : gt`Failed to submit approval decision.`,
              );
            }
            setRespondingId(null);
            return result;
          }}
        />
      </div>
      {error ? (
        <p role="alert" className="text-2xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function ContextualThreadBriefCard({
  node,
  controller,
}: {
  readonly node: PodGravityNode;
  readonly controller: PodGravityController;
}) {
  const gt = useGT();
  const messages = useMessages();
  const digest = controller.digestsByKey.get(node.key);
  const brief = buildPodThreadBrief({ thread: node.thread, digest, resolve: messages });
  const host = shortHostLabel(controller.envLabelById.get(node.thread.environmentId));
  const age = node.tier === "mid" ? gt`live` : formatShortAge(brief.updatedAt, gt`now`);
  const hasAsk = node.tier === "near";

  const cardW = 340;
  const clampedX = Math.max(
    cardW / 2 + 12,
    Math.min(POD_GRAVITY_STAGE.width - cardW / 2 - 12, node.x),
  );
  const leftPct = (clampedX / POD_GRAVITY_STAGE.width) * 100;
  const caretX = Math.max(24, Math.min(cardW - 24, node.x - (clampedX - cardW / 2)));

  // Anchor safely inside the 432px stage so buttons never clip off the bottom edge,
  // while keeping the outer card unclipped so the caret and notification badge stay visible.
  const midTop = Math.max(16, Math.min(82, Math.round(node.y - 84)));
  const farTop = Math.min(118, Math.round(node.y + 32));
  const positionStyle: React.CSSProperties =
    node.tier === "near"
      ? { left: `${leftPct}%`, bottom: 12 }
      : node.tier === "mid"
        ? { left: `${leftPct}%`, top: midTop }
        : { left: `${leftPct}%`, top: farTop };
  const bodyMaxHeight =
    node.tier === "near"
      ? POD_GRAVITY_STAGE.height - 28
      : node.tier === "mid"
        ? Math.max(180, POD_GRAVITY_STAGE.height - midTop - 12)
        : Math.max(180, POD_GRAVITY_STAGE.height - farTop - 12);

  return (
    <div
      data-ctx-card="true"
      className="absolute z-20 -translate-x-1/2 select-text"
      style={positionStyle}
      onClick={(event) => event.stopPropagation()}
    >
      <div
        className="relative w-[340px] max-w-[calc(100vw-3rem)] rounded-2xl border-2 border-primary bg-card shadow-lg ring-2 ring-primary/20"
        style={{ borderLeftWidth: 3.5, borderLeftColor: node.color }}
      >
        {node.tier === "far" ? (
          <span
            aria-hidden
            className="absolute -top-1.5 size-2.5 -translate-x-1/2 rotate-45 border-t border-l border-primary bg-card"
            style={{ left: caretX }}
          />
        ) : null}

        {hasAsk ? (
          <PodNotificationCountBadge count={1} className="absolute -top-2 -right-2 z-10" />
        ) : null}

        <div
          className="flex flex-col gap-2 overflow-y-auto p-3"
          style={{ maxHeight: bodyMaxHeight }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                #{node.spokeNumber}
              </span>
              <span className="truncate text-xs font-semibold text-foreground">
                {node.thread.title}
              </span>
              {host ? (
                <span className="shrink-0 rounded border border-border bg-secondary px-1 py-px font-mono text-3xs font-semibold text-foreground">
                  {host}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              aria-label={gt`Close thread brief`}
              onClick={() => controller.clearSelection()}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-muted-foreground transition-colors hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          </div>

          <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
            <span
              className={
                node.status === "approval" || node.status === "input" || node.status === "request"
                  ? "font-medium text-warning"
                  : node.status === "failed" || node.status === "limited"
                    ? "font-medium text-destructive"
                    : node.tier === "near"
                      ? "font-medium text-success"
                      : ""
              }
            >
              {brief.statusLabel}
            </span>
            {age ? (
              <>
                <span>·</span>
                <span>{age}</span>
              </>
            ) : null}
            {node.thread.branch ? (
              <>
                <span>·</span>
                <span className="truncate font-mono">{node.thread.branch}</span>
              </>
            ) : null}
          </div>

          <div className="flex flex-col gap-1.5 text-xs">
            <div className="rounded-lg border border-border/70 bg-background px-2 py-1.5 leading-snug">
              <span className="mr-1.5 font-mono text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                <T>About</T>
              </span>
              <span className="text-foreground">{brief.about}</span>
            </div>

            <div className="rounded-lg border border-border/70 bg-background px-2 py-1.5 leading-snug">
              <span className="mr-1.5 font-mono text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                <T>Latest</T>
              </span>
              <span className="text-foreground">{brief.latest}</span>
              {brief.runningSubagents.length > 0 ? (
                <div className="mt-1 flex flex-col gap-0.5 border-t border-dashed border-border pt-1 text-2xs text-muted-foreground">
                  {brief.runningSubagents.slice(0, 3).map((sub) => (
                    <span key={sub.id} className="truncate">
                      ↳ {sub.label}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="rounded-lg border border-border/70 bg-background px-2 py-1.5 leading-snug">
              <span className="mr-1.5 font-mono text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                <T>Next</T>
              </span>
              <span className="text-foreground">{brief.next}</span>
            </div>
          </div>

          {node.thread.hasPendingApprovals ? (
            <PodMemberInlineApprovals
              threadRef={scopeThreadRef(node.thread.environmentId, node.thread.id)}
            />
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {node.tier === "near" && !node.thread.hasPendingApprovals ? (
                <button
                  type="button"
                  onClick={() => controller.markMemberRead(node.thread)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-2xs font-medium text-foreground transition-colors hover:bg-secondary"
                >
                  <CheckIcon className="size-3" />
                  <T>Mark read</T>
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => controller.selectThread(node.key, true)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-1 text-2xs font-semibold text-foreground transition-colors hover:bg-primary/20"
              >
                <T>Reply here</T>
                <ArrowDownIcon className="size-3" />
              </button>
            </div>
            <button
              type="button"
              onClick={(event) =>
                controller.openMember(node.thread, {
                  inMain: event.metaKey || event.ctrlKey,
                })
              }
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <T>Open</T>
              <ArrowUpRightIcon className="size-3" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function PodGravityWellHome({
  controller,
  composerDraftTarget,
  orchestratorMessageCount,
  composerInsetBottom,
}: {
  readonly controller: PodGravityController;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly orchestratorMessageCount: number;
  readonly composerInsetBottom: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const prediction = usePodLiveRoutePrediction(controller, composerDraftTarget);
  const [overflowOpen, setOverflowOpen] = useState(false);

  const { group, layout, brief, selectedThreadKey, ghostSpokes } = controller;
  const activeSpokeKey = prediction.kind === "thread" ? podMemberKey(prediction.thread) : null;
  const isPredictedOnly = prediction.kind === "thread" && !prediction.pinned;
  const selectedNode = selectedThreadKey
    ? (layout.nodes.find((node) => node.key === selectedThreadKey) ?? null)
    : null;
  const nearCount = layout.nodes.filter((node) => node.tier === "near").length;
  const overflowUrgentCount = layout.overflowMembers.filter(
    (member) => podGravityTier(member) === "near",
  ).length;

  const latestControllerRef = useRef(controller);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps stable keydown listener reading latest controller without re-subscribing every render
  useEffect(() => {
    latestControllerRef.current = controller;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- global keys 1..8 select spokes and Escape clears selection when composer is not focused
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const current = latestControllerRef.current;
      const target = event.target as HTMLElement | null;
      const isEditing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.isContentEditable === true;
      if (event.key === "Escape" && current.selectedThreadKey !== null) {
        current.clearSelection();
        return;
      }
      if (isEditing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (target?.closest('[role="dialog"], [role="alertdialog"]')) return;
      if (event.key >= "1" && event.key <= "8") {
        const index = Number(event.key) - 1;
        const targetNode = current.layout.nodes[index];
        if (!targetNode) return;
        event.preventDefault();
        if (current.selectedThreadKey === targetNode.key) {
          current.clearSelection();
        } else {
          current.selectThread(targetNode.key, false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const { width: W, height: H, cx: CX, cy: CY, aspect: ASPECT, radii } = POD_GRAVITY_STAGE;

  return (
    <div
      className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pt-3"
      style={{ paddingBottom: Math.max(composerInsetBottom + 10, 132) }}
      onClick={() => {
        setOverflowOpen(false);
        controller.clearSelection();
      }}
    >
      <div
        className="mx-auto my-auto flex w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-xs"
        onClick={(event) => event.stopPropagation()}
      >
        {/* Pod Header Bar */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2.5"
          onClick={(event) => {
            if (!(event.target as HTMLElement).closest("button")) {
              controller.clearSelection();
            }
          }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/10 text-foreground">
              {group.icon ? (
                <ThreadGroupIcon icon={group.icon} className="size-3.5" />
              ) : (
                <LayersIcon className="size-3.5" />
              )}
            </span>
            <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
              {group.name}
            </h1>
            {layout.counts.near > 0 ? (
              <PodNotificationCountBadge count={layout.counts.near} />
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
            <span className="tabular-nums">
              {gt`${{ near: layout.counts.near }} near · ${{ mid: layout.counts.mid }} mid · ${{ far: layout.counts.far }} far`}
            </span>
            {orchestratorMessageCount > 0 ? (
              <button
                type="button"
                onClick={() => controller.setViewMode("chat")}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-2xs font-medium text-foreground transition-colors hover:bg-secondary"
              >
                <MessageSquareIcon className="size-3" />
                {gt`Pod chat (${{ count: orchestratorMessageCount }})`}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => controller.startNewThreadInPod()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <PlusIcon className="size-3" />
              <T>New thread</T>
            </button>
          </div>
        </div>

        {/* ALWAYS-ON Pod Brief pinned at top */}
        <div
          className="flex flex-col gap-2 border-b border-border bg-secondary/30 px-4 py-2.5"
          onClick={(event) => {
            if (!(event.target as HTMLElement).closest("button")) {
              controller.clearSelection();
            }
          }}
        >
          <div className="flex flex-wrap items-baseline gap-2 text-xs text-foreground">
            <span className="shrink-0 rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
              <T>Pod Brief</T>
            </span>
            <span className="min-w-0 flex-1">{brief.summary}</span>
          </div>

          {layout.nodes.length > 0 ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1.15fr_1fr]">
              <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border/80 bg-background px-2.5 py-1.5">
                <span className="font-mono text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                  <T>What&apos;s Latest</T>
                </span>
                <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground">
                  {brief.latestItems.map((item, idx) => (
                    <span key={item.key}>
                      {idx > 0 ? " · " : null}
                      <strong className="font-semibold text-foreground">
                        {item.shortTitle}:
                      </strong>{" "}
                      {item.snippet}
                    </span>
                  ))}
                </p>
              </div>

              <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border/80 bg-background px-2.5 py-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                    <T>What&apos;s Next</T>
                  </span>
                  {brief.nextItems.length > 0 ? (
                    <PodNotificationCountBadge
                      count={brief.nextItems.length}
                      className="h-4 min-w-4 text-3xs"
                    />
                  ) : null}
                </div>
                {brief.nextItems.length === 0 ? (
                  <p className="text-2xs text-muted-foreground">
                    <T>All asks cleared. Everything is running or caught up.</T>
                  </p>
                ) : (
                  <div className="flex flex-col gap-1">
                    {brief.nextItems.slice(0, 3).map((item) => {
                      const active = selectedThreadKey === item.key;
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            if (item.spokeNumber !== null) {
                              controller.selectThread(item.key, false);
                            } else {
                              controller.openMember(item.thread, {
                                inMain: event.metaKey || event.ctrlKey,
                              });
                            }
                          }}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border px-2 py-1 text-left text-2xs transition-colors ${
                            active
                              ? "border-primary bg-primary/10 text-foreground"
                              : "border-border/80 bg-card text-foreground hover:border-primary/60 hover:bg-primary/5"
                          }`}
                        >
                          <span className="min-w-0 truncate">
                            <span
                              className={
                                item.status === "approval" ||
                                item.status === "input" ||
                                item.status === "request"
                                  ? "mr-1 text-warning"
                                  : item.status === "failed" || item.status === "limited"
                                    ? "mr-1 text-destructive"
                                    : "mr-1 text-success"
                              }
                            >
                              {item.status === "approval" ||
                              item.status === "input" ||
                              item.status === "request"
                                ? "◆"
                                : "●"}
                            </span>
                            <strong className="font-semibold">{item.shortTitle}</strong>
                            <span className="text-muted-foreground"> · {item.summary}</span>
                          </span>
                          <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                            {item.spokeNumber !== null ? `#${item.spokeNumber} →` : "↗"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>

        {/* Gravity Well Radar */}
        <div
          data-pod-gravity-stage="true"
          className={`relative h-[432px] w-full select-none ${
            selectedThreadKey ? "cursor-pointer" : "cursor-default"
          }`}
          style={{
            background:
              "radial-gradient(ellipse 92% 70% at 50% 106%, color-mix(in srgb, var(--primary) 7%, transparent) 0%, transparent 66%), var(--background)",
          }}
          onClick={(event) => {
            if (
              !(event.target as HTMLElement).closest("[data-thread-hit]") &&
              !(event.target as HTMLElement).closest("[data-ctx-card]") &&
              !(event.target as HTMLElement).closest("[data-overflow-pop]")
            ) {
              setOverflowOpen(false);
              controller.clearSelection();
            }
          }}
        >
          {/* SVG concentric arcs + permanent spokes (clipped inside its own overflow-hidden layer) */}
          <div className="pointer-events-none absolute inset-0 overflow-hidden">
            <svg
              aria-hidden
              className="size-full"
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="none"
            >
              <ellipse
                cx={CX}
                cy={CY}
                rx={radii.far * ASPECT}
                ry={radii.far}
                fill="none"
                stroke="var(--muted-foreground)"
                strokeDasharray="3 5"
                opacity={0.22}
              />
              <ellipse
                cx={CX}
                cy={CY}
                rx={radii.mid * ASPECT}
                ry={radii.mid}
                fill="none"
                stroke="var(--muted-foreground)"
                strokeDasharray="4 4"
                opacity={0.28}
              />
              <ellipse
                cx={CX}
                cy={CY}
                rx={radii.near * ASPECT}
                ry={radii.near}
                fill="none"
                className="text-destructive"
                stroke="currentColor"
                strokeWidth={1.35}
                opacity={0.45}
              />
              {layout.nodes.map((node) => {
                const isSelected = selectedThreadKey === node.key;
                const isPred = isPredictedOnly && activeSpokeKey === node.key;
                const colorClass = isSelected
                  ? "text-primary"
                  : isPred
                    ? "text-success"
                    : node.tier === "near"
                      ? "text-destructive"
                      : "text-muted-foreground";
                const strokeWidth = isSelected || isPred ? 2.8 : node.tier === "near" ? 1.5 : 1;
                const opacity =
                  isSelected || isPred
                    ? 0.95
                    : selectedThreadKey
                      ? 0.14
                      : node.tier === "near"
                        ? 0.38
                        : 0.2;
                return (
                  <line
                    key={node.key}
                    x1={CX}
                    y1={CY}
                    x2={node.x}
                    y2={node.y}
                    className={colorClass}
                    stroke="currentColor"
                    strokeWidth={strokeWidth}
                    strokeDasharray={isPred ? "6 4" : undefined}
                    opacity={opacity}
                  />
                );
              })}
            </svg>
          </div>

          {/* Tier arc labels */}
          <span className="pointer-events-none absolute top-3 left-3 font-mono text-3xs font-semibold tracking-wider text-muted-foreground/75 uppercase">
            <T>Far · Quiet</T>
          </span>
          <span className="pointer-events-none absolute top-[156px] left-3 font-mono text-3xs font-semibold tracking-wider text-muted-foreground/75 uppercase">
            <T>Mid · Working</T>
          </span>
          <span className="pointer-events-none absolute top-[272px] left-3 font-mono text-3xs font-semibold tracking-wider text-destructive/80 uppercase">
            <T>Near · Needs you</T>
          </span>

          {/* Top-right utility cluster: clear hint + overflow pill never collide */}
          <div className="absolute top-2.5 right-3 z-10 flex items-center gap-1.5">
            {selectedThreadKey ? (
              <span className="pointer-events-none rounded-full border border-border bg-card/90 px-2.5 py-0.5 text-3xs text-muted-foreground">
                <T>Click empty space or Esc to clear</T>
              </span>
            ) : null}

            {layout.overflowMembers.length > 0 ? (
              <div data-overflow-pop="true" className="relative">
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setOverflowOpen((open) => !open);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border bg-card/90 px-2.5 py-0.5 text-3xs font-medium text-muted-foreground hover:border-primary hover:text-foreground"
                >
                  <span>{gt`+${{ count: layout.overflowMembers.length }} more`}</span>
                  {overflowUrgentCount > 0 ? (
                    <PodNotificationCountBadge
                      count={overflowUrgentCount}
                      className="h-3.5 min-w-3.5 text-3xs"
                    />
                  ) : null}
                </button>
                {overflowOpen ? (
                  <div className="absolute right-0 mt-1 flex max-h-52 w-64 flex-col gap-1 overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-lg">
                    {layout.overflowMembers.map((member) => (
                      <button
                        key={podMemberKey(member)}
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          setOverflowOpen(false);
                          controller.openMember(member, {
                            inMain: event.metaKey || event.ctrlKey,
                          });
                        }}
                        className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-2xs text-foreground hover:bg-accent"
                      >
                        <span className="truncate">{member.title}</span>
                        <ArrowUpRightIcon className="size-3 shrink-0 text-muted-foreground" />
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {layout.nodes.length === 0 ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 px-6 text-center">
              <LayersIcon className="size-5 text-muted-foreground/70" />
              <p className="text-xs font-medium text-foreground">
                <T>No member threads in this Pod yet</T>
              </p>
              <p className="max-w-xs text-2xs text-muted-foreground">
                <T>
                  Type below to start the first thread in this Pod, or ask a question across your
                  work.
                </T>
              </p>
            </div>
          ) : null}

          {/* Ghost slots while a recently answered Near thread is actively working on Mid */}
          {[...ghostSpokes].map((spokeIdx) => {
            const node = layout.nodes.find((n) => n.spokeIndex === spokeIdx);
            if (!node || node.tier !== "mid") return null;
            return (
              <div
                key={`ghost-${spokeIdx}`}
                className="pointer-events-none absolute z-[1] w-44 -translate-x-1/2 -translate-y-1/2 rounded-xl border border-dashed border-border px-2.5 py-1.5 text-center text-3xs text-muted-foreground/60"
                style={{ left: `${node.nearPos.xPct}%`, top: `${node.nearPos.yPct}%` }}
              >
                {gt`${{ title: node.shortTitle }} · working ↑`}
              </div>
            );
          })}

          {/* Thread nodes on their permanent spokes */}
          {layout.nodes.map((node) => {
            const isSelected = selectedThreadKey === node.key;
            const isPred = isPredictedOnly && activeSpokeKey === node.key;
            const dimmed = Boolean(selectedThreadKey && !isSelected);
            const host = shortHostLabel(controller.envLabelById.get(node.thread.environmentId));
            const digest = controller.digestsByKey.get(node.key);
            const brief = buildPodThreadBrief({ thread: node.thread, digest, resolve: messages });

            if (isSelected && (node.tier === "near" || node.tier === "mid")) {
              return null;
            }

            const baseNodeClass = `absolute z-[2] -translate-x-1/2 -translate-y-1/2 transition-all duration-200 hover:z-10 focus-within:z-10 ${
              dimmed ? "opacity-35 hover:opacity-90" : ""
            } ${isSelected ? "z-10" : ""}`;

            if (node.tier === "near") {
              // Full capsule when only one thread needs attention; compact Near chips when multiple
              // threads compete on adjacent spokes so cards never overlap each other.
              if (nearCount > 1) {
                return (
                  <div
                    key={node.key}
                    className={baseNodeClass}
                    style={{ left: `${node.xPct}%`, top: `${node.yPct}%` }}
                  >
                    <button
                      type="button"
                      data-thread-hit={node.key}
                      aria-label={`${node.thread.title} (#${node.spokeNumber})`}
                      onClick={(event) => {
                        event.stopPropagation();
                        controller.selectThread(node.key, false);
                      }}
                      className={`relative flex max-w-[168px] cursor-pointer items-center gap-1.5 rounded-full border bg-card px-2.5 py-1.5 shadow-sm transition-all hover:-translate-y-0.5 hover:border-primary/70 hover:shadow-md ${
                        isPred ? "border-success ring-2 ring-success/25" : "border-destructive/55"
                      }`}
                    >
                      <PodNotificationCountBadge count={1} className="absolute -top-2 -right-1.5" />
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={{ backgroundColor: node.color }}
                      />
                      <span className="truncate text-2xs font-semibold text-foreground">
                        {node.shortTitle}
                      </span>
                      <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                        #{node.spokeNumber}
                      </span>
                    </button>
                  </div>
                );
              }

              return (
                <div
                  key={node.key}
                  className={baseNodeClass}
                  style={{ left: `${node.xPct}%`, top: `${node.yPct}%` }}
                >
                  <div
                    role="button"
                    tabIndex={0}
                    data-thread-hit={node.key}
                    onClick={(event) => {
                      event.stopPropagation();
                      controller.selectThread(node.key, false);
                    }}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        controller.selectThread(node.key, false);
                      }
                    }}
                    className={`relative flex w-[242px] cursor-pointer flex-col gap-1.5 rounded-2xl border bg-card px-3 py-2.5 shadow-sm transition-all hover:-translate-y-0.5 hover:border-primary/70 hover:shadow-md ${
                      isPred ? "border-success ring-2 ring-success/25" : "border-destructive/45"
                    }`}
                  >
                    <PodNotificationCountBadge count={1} className="absolute -top-2 -right-2" />
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-xs font-semibold text-foreground">
                        {node.thread.title}
                      </span>
                      <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                        #{node.spokeNumber}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 text-3xs text-muted-foreground">
                      {host ? (
                        <span className="rounded border border-border bg-secondary px-1 py-px font-mono font-semibold text-foreground">
                          {host}
                        </span>
                      ) : null}
                      <span>{brief.statusLabel}</span>
                      <span>· {formatShortAge(brief.updatedAt, gt`now`)}</span>
                    </div>
                    <p className="line-clamp-2 text-2xs leading-snug text-muted-foreground">
                      {brief.latest}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {node.thread.hasPendingApprovals ? (
                        <PodMemberInlineApprovals
                          threadRef={scopeThreadRef(node.thread.environmentId, node.thread.id)}
                          compact
                        />
                      ) : null}
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          controller.selectThread(node.key, true);
                        }}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-0.5 text-2xs font-semibold text-foreground transition-colors hover:bg-primary/20"
                      >
                        <T>Reply here</T>
                      </button>
                    </div>
                  </div>
                </div>
              );
            }

            if (node.tier === "mid") {
              const subCount = brief.runningSubagents.length;
              return (
                <div
                  key={node.key}
                  className={baseNodeClass}
                  style={{ left: `${node.xPct}%`, top: `${node.yPct}%` }}
                >
                  <button
                    type="button"
                    data-thread-hit={node.key}
                    aria-label={`${node.thread.title} (#${node.spokeNumber})`}
                    onClick={(event) => {
                      event.stopPropagation();
                      controller.selectThread(node.key, false);
                    }}
                    className={`flex min-w-[144px] cursor-pointer flex-col items-center gap-1 rounded-2xl border px-3 py-2 text-center transition-all hover:-translate-y-0.5 hover:border-primary/60 hover:bg-card hover:shadow-sm ${
                      isPred
                        ? "border-success bg-card ring-2 ring-success/25"
                        : "border-transparent bg-transparent"
                    }`}
                  >
                    <div className="relative flex size-10 items-center justify-center rounded-full border border-border bg-secondary/90 text-xs font-bold text-foreground">
                      {node.glyph}
                      {subCount > 0 ? (
                        <span
                          aria-hidden
                          className="absolute -top-0.5 right-0 size-2.5 rounded-full border-2 border-background bg-primary"
                        />
                      ) : null}
                      {subCount > 1 ? (
                        <span
                          aria-hidden
                          className="absolute right-0 -bottom-0.5 size-2.5 rounded-full border-2 border-background bg-primary"
                        />
                      ) : null}
                    </div>
                    <span className="inline-flex items-center gap-1 text-2xs font-semibold text-foreground">
                      <span className="max-w-24 truncate">{node.shortTitle}</span>
                      {host ? (
                        <span className="rounded border border-border bg-secondary px-1 py-px font-mono text-3xs">
                          {host}
                        </span>
                      ) : null}
                      <span className="font-mono text-3xs text-muted-foreground">
                        #{node.spokeNumber}
                      </span>
                    </span>
                    <span className="max-w-36 truncate text-3xs text-muted-foreground">
                      {brief.latest}
                    </span>
                  </button>
                </div>
              );
            }

            // FAR quiet pill
            const isSettled = node.thread.settledAt != null;
            return (
              <div
                key={node.key}
                className={baseNodeClass}
                style={{ left: `${node.xPct}%`, top: `${node.yPct}%` }}
              >
                <button
                  type="button"
                  data-thread-hit={node.key}
                  aria-label={`${node.thread.title} (#${node.spokeNumber})`}
                  onClick={(event) => {
                    event.stopPropagation();
                    controller.selectThread(node.key, false);
                  }}
                  className={`flex min-w-[120px] cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left transition-all hover:-translate-y-0.5 hover:border-primary/60 hover:bg-card hover:shadow-xs ${
                    isSelected
                      ? "border-primary bg-card ring-2 ring-primary/25"
                      : "border-border/80 bg-card/85"
                  }`}
                >
                  <span
                    aria-hidden
                    className={`shrink-0 rounded-full ${
                      isSelected
                        ? "size-2.5 bg-primary"
                        : isSettled
                          ? "size-1.5 bg-muted-foreground/60"
                          : "size-2.5 border border-muted-foreground bg-card"
                    }`}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="inline-flex items-center gap-1 truncate text-2xs font-semibold text-foreground">
                      <span className="max-w-24 truncate">{node.shortTitle}</span>
                      <span className="font-mono text-3xs font-normal text-muted-foreground">
                        {host ? `${host} · ` : ""}#{node.spokeNumber}
                      </span>
                    </span>
                    <span className="truncate text-3xs text-muted-foreground">
                      {isSettled ? gt`settled` : `✓ ${formatShortAge(brief.updatedAt, gt`now`)}`}
                    </span>
                  </span>
                </button>
              </div>
            );
          })}

          {/* Contextual Thread Brief inside the Gravity Well */}
          {selectedNode ? (
            <ContextualThreadBriefCard node={selectedNode} controller={controller} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Compact route bar mounted right above the standard `ChatComposer` via `ChatView`'s `composerTop`
 * slot. Shows the live route chip (`Auto`, pinned spoke, predicted child thread, `+ New thread`, or
 * `Pod answers`) and the brief sent confirmation receipt.
 */
export function PodRouteBar({
  controller,
  composerDraftTarget,
}: {
  readonly controller: PodGravityController;
  readonly composerDraftTarget: ComposerThreadTarget;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const prediction = usePodLiveRoutePrediction(controller, composerDraftTarget);
  const { receipt } = controller;

  let chipLabel: string;
  let chipTone: string;
  let showClear = false;
  if (prediction.kind === "thread") {
    const host = shortHostLabel(controller.envLabelById.get(prediction.thread.environmentId));
    const title = podGravityShortTitle(prediction.thread.title, 24);
    chipLabel = host
      ? `${prediction.pinned ? "↳" : "⇢"} ${title} [${host}]`
      : `${prediction.pinned ? "↳" : "⇢"} ${title}`;
    chipTone = prediction.pinned
      ? "border-primary/50 bg-primary/12 text-foreground"
      : "border-success/50 bg-success/12 text-foreground";
    showClear = prediction.pinned;
  } else if (prediction.kind === "new") {
    chipLabel = gt`⇢ + New thread in Pod`;
    chipTone = "border-info/50 bg-info/12 text-foreground";
  } else if (prediction.kind === "pod") {
    chipLabel = gt`⇢ Pod orchestrator answers`;
    chipTone = "border-border bg-secondary text-foreground";
  } else {
    chipLabel = gt`⇢ Auto-route`;
    chipTone = "border-border bg-secondary/80 text-muted-foreground";
  }

  return (
    <div className="mb-1.5 flex flex-col gap-1.5">
      {receipt ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-success/35 bg-success/10 px-2.5 py-1 text-2xs text-foreground">
          <span className="truncate font-medium">✓ {receipt.label}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(receipt.targetRef),
                });
              }}
              className="cursor-pointer rounded border border-border bg-background px-1.5 py-0.5 text-3xs font-medium text-foreground hover:bg-secondary"
            >
              <T>Open</T> ↗
            </button>
            <button
              type="button"
              onClick={() => controller.dismissReceipt()}
              className="cursor-pointer rounded px-1 text-muted-foreground hover:text-foreground"
              aria-label={gt`Dismiss`}
            >
              <XIcon className="size-3" />
            </button>
          </div>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2 px-1">
        <span
          data-pod-route-chip="true"
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-semibold ${chipTone}`}
        >
          <span>{chipLabel}</span>
          {showClear ? (
            <button
              type="button"
              aria-label={gt`Clear target thread`}
              onClick={() => controller.clearSelection()}
              className="inline-flex cursor-pointer items-center text-muted-foreground hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          ) : null}
        </span>

        {controller.viewMode === "chat" ? (
          <button
            type="button"
            onClick={() => controller.setViewMode("well")}
            className="cursor-pointer text-2xs font-medium text-primary hover:underline"
          >
            <T>← Back to Gravity Well</T>
          </button>
        ) : (
          <span className="hidden text-3xs text-muted-foreground sm:inline">
            {prediction.kind === "thread" && prediction.pinned ? (
              <T>Follow-ups send directly to this thread</T>
            ) : (
              <T>Type to auto-route, ask the Pod, or click any spoke</T>
            )}
          </span>
        )}
      </div>
    </div>
  );
}
