import { useAtomValue } from "@effect/atom-react";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import {
  countPreparingComposerImages,
  usePreparingComposerImages,
} from "../../components/chat/preparingComposerImages";
import { allowWorkstreamUploadRetries } from "../../lib/attachmentUploadQueue";
import { ReplyAge } from "./RelativeAge";
import {
  pruneWorkstreamTabs,
  workstreamSendPayload,
  workstreamSendIdentity,
  recoverPendingSend,
  movePendingSend,
  type PendingWorkstreamSend,
} from "./chatState.logic";
import { dictionary } from "./dictionary";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { useEffect, useLayoutEffect, useState, useRef, type ReactNode } from "react";
import { WorkstreamFullThreadContext, WorkstreamThreadOpenContext } from "./chatContext";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { useStableCallback } from "../../hooks/useStableCallback";
import { getClientSettings } from "../../hooks/useSettings";
import { useGT, T } from "gt-react";
import type { EnvironmentId, ScopedThreadRef, WorkstreamSendReceipt } from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import {
  destinationAvailable,
  threadKey,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import ChatView from "../../components/ChatView";
import WorkflowThreadPane from "../../components/workflows/WorkflowThreadPane";
import { ComposerHandleContext } from "../../composerHandleContext";
import { BackgroundThreadContext } from "../../components/chat/backgroundThread";
import { Button } from "../../components/ui/button";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "../../components/ui/select";
import { useProjects } from "../../state/entities";
import { WorkstreamReceiptCard } from "./SentCard";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkstreamAvailability } from "./availability";
import { newDraftId, newThreadId, newMessageId } from "../../lib/utils";
import { useWorkstreams } from "./hooks";
import { commands, refreshWorkstreamStatus } from "./state";
import { WorkstreamChatLayout } from "./ChatLayout";
import { useWorkstreamDrafts } from "./actionState";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { snapshotMember, snapshotPrs } from "./model";
import { useNavigate } from "@tanstack/react-router";
import { buildThreadRouteParams } from "../../threadRoutes";

// Sends still awaiting their response in this page session; a remount must not "recover" them.
const sendsInFlight = new Set<string>();
// Module-level so the component stays free of try/finally, which React Compiler skips.
async function trackInFlight<T>(sendId: string, run: () => Promise<T>) {
  sendsInFlight.add(sendId);
  try {
    return await run();
  } finally {
    sendsInFlight.delete(sendId);
  }
}

export function WorkstreamChat({
  workstream: w,
  overview,
  fleetHeader,
}: {
  workstream: Workstream;
  overview: ReactNode;
  fleetHeader?: ReactNode;
}) {
  const data = useWorkstreams();
  const gt = useGT();
  const navigate = useNavigate();
  const lead = w.lead;
  const ids = useConnectedEnvironmentIds();
  const permitted = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const machine =
    lead?.environmentId ??
    data.organizer ??
    [...ids].sort().find((id) => permitted.has(id) && data.machineStatuses.has(id)) ??
    [...ids].sort().find((id) => data.machineStatuses.has(id)) ??
    null;
  const access = useWorkstreamAvailability(machine);
  const linked = useLinkedEnvironments(machine);
  const view = useWorkstreamDrafts();
  const loaded = useAtomValue(liveShellEnvironmentIdsAtom);
  const savedTabs = view.tabs[w.name] ?? [];
  // Tabs opened on purpose this session (links, refusal cards, new threads) skip the membership
  // check; saved tabs from earlier sessions are pruned once their machine proves them gone.
  const [openedHere, setOpenedHere] = useState(() => new Set<string>());
  const tabs = data.environments.isReady
    ? pruneWorkstreamTabs(
        savedTabs,
        data.environments.presentationById,
        loaded,
        w.threads,
        openedHere,
      )
    : savedTabs;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retire saved references once authoritative machine state proves they no longer belong here
  useEffect(() => {
    if (tabs.length === savedTabs.length) return;
    useWorkstreamDrafts.setState((s) => ({
      tabs: dictionary<readonly ScopedThreadRef[]>(s.tabs, { [w.name]: tabs }),
      panel: dictionary(s.panel, {
        [w.name]: tabs.some((t) => threadKey(t) === s.panel[w.name])
          ? s.panel[w.name]!
          : "overview",
      }),
    }));
  }, [tabs, savedTabs, w.name]);
  const setTabs = (
    next:
      | readonly ScopedThreadRef[]
      | ((current: readonly ScopedThreadRef[]) => readonly ScopedThreadRef[]),
  ) =>
    useWorkstreamDrafts.setState((s) => ({
      tabs: dictionary(s.tabs, {
        [w.name]: typeof next === "function" ? next(s.tabs[w.name] ?? []) : next,
      }),
    }));
  const selected = view.panel[w.name] ?? "overview";
  const select = (key: string) =>
    useWorkstreamDrafts.setState((s) => ({ panel: dictionary(s.panel, { [w.name]: key }) }));
  const open = (ref: ScopedThreadRef) => {
    setOpenedHere((current) => new Set([...current, threadKey(ref)]));
    setTabs((current) =>
      current.some((t) => threadKey(t) === threadKey(ref)) ? current : [...current, ref],
    );
    select(threadKey(ref));
  };
  const [error, setError] = useState(false);
  const [receiptList, setReceiptList] = useState<{
    environmentId: EnvironmentId;
    items: readonly WorkstreamSendReceipt[];
  } | null>(null);
  const receipts = receiptList?.environmentId === machine ? receiptList.items : [];
  const recordReceipts = (origin: EnvironmentId, items: readonly WorkstreamSendReceipt[]) => {
    setReceiptList((current) => {
      const previous = current?.environmentId === origin ? current.items : [];
      const byId = new Map([...previous, ...items].map((r) => [r.sendId, r]));
      return {
        environmentId: origin,
        items: [...byId.values()]
          .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 10),
      };
    });
  };
  const [pending, setPending] = useState<{
    sendId: string;
    text: string;
    previews: readonly string[];
  } | null>(null);
  const [showMore, setShowMore] = useState(false);
  const [startedHere, setStartedHere] = useState<string | null>(null);
  const scratch = useScratchProject();
  const projects = useProjects();
  const snapshot = useAtomCommand(commands.snapshot, { reportFailure: false });
  const send = useAtomCommand(commands.send, { reportFailure: false });
  const sends = useAtomCommand(commands.sends, { reportFailure: false });
  const leadShell = lead
    ? data.shells.find((s) => s.environmentId === lead.environmentId && s.id === lead.threadId)
    : null;
  const draftId = view.chatDrafts[w.name];
  const draft = useComposerDraftStore((s) => (draftId ? s.getDraftThread(draftId) : null));
  const localProjects = w.threads.flatMap((t) => {
    const shell = data.shells.find((s) => s.environmentId === machine && s.id === t.threadId);
    return t.environmentId === machine && shell ? [shell.projectId] : [];
  });
  const mainProjectId = localProjects.toSorted(
    (a, b) =>
      localProjects.filter((id) => id === b).length - localProjects.filter((id) => id === a).length,
  )[0];
  const savedSend = view.pendingSends[w.name];
  const unverified = !!savedSend && savedSend.environmentId !== machine;
  const draftReady = !!draft && draft.environmentId === machine && !unverified;
  // Mounting a composer with an available destination starts uploads before Send.
  const hasContent = useComposerDraftStore((s) =>
    draftId ? composerDraftHasUserContent(s.getComposerDraft(draftId)) : false,
  );
  const preparing = usePreparingComposerImages(draftId ?? "");
  const needsChoice =
    !draftReady && !!(hasContent || preparing.length || savedSend || view.chat[w.name]);
  const legacyText =
    !draft && !savedSend && !!view.chat[w.name] && !hasContent && !preparing.length;
  const destinationLabel =
    needsChoice && !legacyText ? gt`Move to ${{ machine: access.label }}` : gt`Send to`;
  const [lostAttachments, setLostAttachments] = useState(false);
  const [projectFailed, setProjectFailed] = useState(false);
  const bindingRequest = useRef(0);
  const machineStatus = machine ? data.machineStatuses.get(machine) : undefined;
  type Target = (typeof view.sendTargets)[string];
  const selectTarget = (next: Target, id: NonNullable<typeof draftId>) => {
    useWorkstreamDrafts.setState((s) => ({
      sendTargets: dictionary<Target>(s.sendTargets, { [w.name]: next }),
    }));
    const store = useComposerDraftStore.getState();
    if (next.loadedRuntimeMode) store.setRuntimeMode(id, next.loadedRuntimeMode);
    if (next.loadedModel)
      store.setModelSelection(id, next.loadedModel, { explicit: true, replaceOptions: true });
  };
  const canTarget = (next: Target) =>
    destinationAvailable(next, machine, machineStatus, w.threads) &&
    (next.type !== "thread" ||
      !next.loadedRuntimeMode ||
      data.shells.find((s) => s.environmentId === machine && s.id === next.threadId)
        ?.runtimeMode === next.loadedRuntimeMode);
  const stillAvailable = useStableCallback(
    (destination: typeof machine, next: Target) =>
      destination === machine && access.canOperate && canTarget(next),
  );
  const initializeDraft = useStableCallback(async (destination: typeof machine, next?: Target) => {
    if (
      !machine ||
      machine !== destination ||
      !access.canOperate ||
      draftReady ||
      (needsChoice && !next)
    )
      return;
    const request = ++bindingRequest.current;
    const project =
      projects.find((p) => p.environmentId === machine && p.id === mainProjectId) ??
      (await scratch.openScratchProject(machine));
    if (bindingRequest.current !== request || (next && !stillAvailable(machine, next))) return;
    const current = useWorkstreamDrafts.getState();
    const store = useComposerDraftStore.getState();
    if (
      current.chatDrafts[w.name] !== draftId ||
      (draftId && store.getDraftThread(draftId) !== draft)
    )
      return;
    const unresolved = current.pendingSends[w.name];
    if (unresolved !== savedSend || (unresolved && sendsInFlight.has(unresolved.sendId))) return;
    if (
      !next &&
      (unresolved ||
        current.chat[w.name] ||
        (draftId &&
          (composerDraftHasUserContent(store.getComposerDraft(draftId)) ||
            countPreparingComposerImages(draftId))))
    )
      return;
    setProjectFailed(!project);
    if (!project) return;
    const id = draftId ?? newDraftId();
    if (next) selectTarget(next, id);
    store.setLogicalProjectDraftThreadId(
      `workstream:${machine}:${w.name}`,
      scopeProjectRef(machine, project.id),
      id,
      {
        threadId: store.getDraftThread(id)?.threadId ?? newThreadId(),
        environmentSelection: "manual",
        envMode: "local",
        runtimeMode: resolveProjectSettings(
          appAtomRegistry.get(serverEnvironment.settingsValueAtom(machine)) ??
            DEFAULT_SERVER_SETTINGS,
          project.id,
          project,
        ).settings.defaultRuntimeMode,
      },
    );
    const composer = store.getComposerDraft(id);
    const text = composer?.prompt || current.chat[w.name] || "";
    const moved = unresolved ? movePendingSend(unresolved, machine, text) : { pending: null, text };
    if (moved.text && moved.text !== composer?.prompt) store.setPrompt(id, moved.text);
    if (
      unresolved &&
      !moved.pending &&
      unresolved.attachmentCount > 0 &&
      !composer?.images.length &&
      !composer?.files.length
    )
      setLostAttachments(true);
    useWorkstreamDrafts.setState((s) => ({
      chatDrafts: dictionary(s.chatDrafts, { [w.name]: id }),
      chat: dictionary(s.chat, { [w.name]: "" }),
      pendingSends:
        unresolved && !moved.pending
          ? dictionary<PendingWorkstreamSend | null>(s.pendingSends, { [w.name]: null })
          : s.pendingSends,
    }));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a scratch project may open after the user leaves or the draft changes machines
  useLayoutEffect(() => {
    if (machine && access.canOperate && !draftReady && !needsChoice) void initializeDraft(machine);
    return () => {
      bindingRequest.current++;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- replacing the draft invalidates a pending open even if both bindings are on the same machine
  }, [machine, access.canOperate, draftId, draft, draftReady, needsChoice, initializeDraft]);
  const target = view.sendTargets[w.name] ?? { type: "auto" as const };
  const available = canTarget(target);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- withdraw permission from the upload queue when the destination becomes unavailable
  useLayoutEffect(() => {
    if (draftId && machine && draftReady && access.canOperate && available)
      return allowWorkstreamUploadRetries(draftId, machine);
  }, [draftId, machine, draftReady, access.canOperate, available]);
  const selectedMember =
    target.type === "thread" && available
      ? w.threads.find(
          (t) => t.environmentId === target.environmentId && t.threadId === target.threadId,
        )
      : undefined;
  const [recoverSendId] = useState(
    () => useWorkstreamDrafts.getState().pendingSends[w.name]?.sendId,
  );
  const recovered = useRef(false);
  const previewSend = useRef<PendingWorkstreamSend | null>(null);
  const refusedSend = useRef<PendingWorkstreamSend | null>(null);
  const receiptRequest = useRef(0);
  const isCurrentMachine = useStableCallback((origin: EnvironmentId) => origin === machine);
  const readReceipts = useStableCallback(async () => {
    if (!machine) return;
    const request = ++receiptRequest.current;
    const result = await sends({ environmentId: machine, input: { name: w.name } });
    if (request !== receiptRequest.current || !isCurrentMachine(machine)) return;
    if (result._tag === "Success") {
      if (
        draftId &&
        draftReady &&
        useWorkstreamDrafts.getState().chatDrafts[w.name] === draftId &&
        useComposerDraftStore.getState().getDraftThread(draftId)?.environmentId === machine &&
        !recovered.current
      ) {
        const unresolved = useWorkstreamDrafts.getState().pendingSends[w.name];
        if (unresolved && unresolved.sendId === recoverSendId) {
          const store = useComposerDraftStore.getState();
          const decision = recoverPendingSend({
            environmentId: machine,
            pending: unresolved,
            receipts: result.value,
            inFlight: sendsInFlight.has(unresolved.sendId),
            composerText: store.getComposerDraft(draftId)?.prompt ?? "",
            composerAttachmentCount:
              (store.getComposerDraft(draftId)?.images.length ?? 0) +
              (store.getComposerDraft(draftId)?.files.length ?? 0),
          });
          if (decision.action !== "skip") {
            recovered.current = true;
            if (decision.restoreText !== undefined) store.setPrompt(draftId, decision.restoreText);
            if (decision.lostAttachments) setLostAttachments(true);
            useWorkstreamDrafts.setState((s) => ({
              pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
                [w.name]: decision.action === "keep" ? decision.pending : null,
              }),
            }));
          }
        }
      }
      recordReceipts(machine, result.value);
    }
  });
  const activity =
    `${leadShell?.updatedAt}:${JSON.stringify(leadShell?.latestRun)}|` +
    w.threads.map((t) => `${threadKey(t)}:${t.updatedAt}:${t.messageCount}`).join("|");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh durable receipts when server member activity changes, with no polling
  useEffect(() => {
    void readReceipts();
    return () => {
      receiptRequest.current++;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- member activity, identity and machine changes invalidate the server receipts read by this stable callback
  }, [machine, w.name, activity, draftId, draftReady, readReceipts]);
  const refresh = useStableCallback(async () => {
    if (!machine) return false;
    const result = await snapshot({
      environmentId: machine,
      input: {
        name: w.name,
        ...(lead ? { leadThreadId: lead.threadId } : {}),
        goal: data.goals[w.name] ?? data.briefs[w.name]?.goal ?? "",
        members: w.threads.slice(0, 300).map((t) => {
          const env = data.environments.presentationById.get(t.environmentId);
          return snapshotMember(t, {
            digest: data.digests.find((d) => threadKey(d) === threadKey(t)),
            projectId:
              data.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId)
                ?.projectId ?? null,
            machine: env?.entry.target.label ?? "",
            reachable:
              (t.environmentId === machine || linked.has(t.environmentId)) &&
              env?.connection.phase === "connected" &&
              t.automaticEligible !== false,
          });
        }),
        prs: snapshotPrs(w.lanes),
      },
    });
    if (!isCurrentMachine(machine)) return false;
    setError(result._tag !== "Success");
    return result._tag === "Success";
  });
  const redirectSend: NonNullable<
    Parameters<
      typeof import("../../components/chat/useComposerSend").useComposerSend
    >[0]["redirectSend"]
  > = async (message) => {
    if (!machine || !draft || !draftReady || !stillAvailable(machine, target)) return false;
    const draftModel = draftId
      ? useComposerDraftStore.getState().getComposerDraft(draftId)?.modelSelectionByProvider[
          message.modelSelection.instanceId
        ]
      : undefined;
    const pending = useWorkstreamDrafts.getState().pendingSends[w.name];
    if (!pending || pending !== previewSend.current || pending.environmentId !== machine)
      return false;
    const {
      identity,
      target: sendTarget,
      modelSelection,
      runtimeMode,
    } = workstreamSendPayload(
      {
        environmentId: machine,
        pending,
        previewIdentity: pending,
        target,
        text: message.composerText,
        attachments: message.composerAttachments,
        modelSelection: message.modelSelection,
        ...(draftModel ? { draftModel } : {}),
        runtimeMode: message.runtimeMode,
        ...(lead ? { leadThreadId: lead.threadId } : {}),
      },
      newMessageId,
    );
    const { sendId } = identity;
    const ownsSend = () => useWorkstreamDrafts.getState().pendingSends[w.name] === identity;
    return trackInFlight(sendId, async () => {
      if (!(await refresh()) || !ownsSend()) return false;
      const fallback =
        target.type === "thread"
          ? null
          : (projects.find((p) => p.environmentId === machine && p.isScratch) ??
            (await scratch.openScratchProject(machine)));
      if (!stillAvailable(machine, target) || !ownsSend()) return false;
      const result = await send({
        environmentId: machine,
        input: {
          name: w.name,
          sendId,
          target: sendTarget,
          message: {
            text: message.text,
            attachments: message.attachments,
            ...(message.context ? { context: message.context } : {}),
          },
          ...(modelSelection ? { modelSelection } : {}),
          ...(runtimeMode ? { runtimeMode } : {}),
          followUpBehavior:
            message.dispatchMode === "queue"
              ? "queue"
              : message.dispatchMode === "steer"
                ? "steer"
                : getClientSettings().followUpBehavior,
          projectId: mainProjectId ?? draft.projectId,
          ...(fallback ? { scratchProjectId: fallback.id } : {}),
        },
      });
      if (!ownsSend()) return result._tag === "Success" && result.value.status !== "refused";
      const current = isCurrentMachine(machine);
      if (current) setError(result._tag !== "Success");
      if (result._tag !== "Success") return false;
      const receipt = result.value;
      if (current) {
        recordReceipts(machine, [receipt]);
        void readReceipts();
        setLostAttachments(false);
      }
      if (receipt.status === "refused") {
        // Keep the binding until the composer has put the rejected attachments back.
        refusedSend.current = identity;
        if (target.type === "auto") refreshWorkstreamStatus();
        return false;
      }
      useWorkstreamDrafts.setState((s) => ({
        pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
          [w.name]: null,
        }),
      }));
      if (current && receipt.threadId && receipt.environmentId) {
        const ref = scopeThreadRef(receipt.environmentId, receipt.threadId);
        useWorkstreamDrafts.setState({ highlight: { key: threadKey(ref), sendId } });
        if (useWorkstreamDrafts.getState().sendTargets[w.name] === view.sendTargets[w.name]) {
          if (receipt.status === "started") setStartedHere(receipt.sendId);
          const next =
            receipt.status === "started" && target.type === "new"
              ? {
                  type: "thread" as const,
                  ...ref,
                  loadedModel: message.modelSelection,
                  loadedRuntimeMode: message.runtimeMode,
                }
              : target.type === "thread" &&
                  runtimeMode &&
                  target.threadId === ref.threadId &&
                  target.environmentId === ref.environmentId
                ? { ...target, loadedRuntimeMode: runtimeMode }
                : null;
          if (next)
            useWorkstreamDrafts.setState((s) => ({
              sendTargets: dictionary<Target>(s.sendTargets, { [w.name]: next }),
            }));
        }
      }
      return true;
    });
  };
  const visibleReceipts = receipts.filter(
    (r) => !(view.dismissedSends[w.name] ?? []).includes(r.sendId),
  );
  const returns = (
    <div className="space-y-2">
      <div className="max-h-72 space-y-2 overflow-auto">
        {lostAttachments ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Attachments could not be recovered after reload. Attach them again before retrying.
            </T>
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            <T>
              Couldn't refresh or send. Your message is still here. Check the machine connection and
              try again.
            </T>
          </p>
        ) : null}
        {savedSend &&
        !pending &&
        !hasContent &&
        !preparing.length &&
        !sendsInFlight.has(savedSend.sendId) ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <T>Delivery is unconfirmed. Discarding the retry won't cancel the message.</T>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                if (
                  sendsInFlight.has(savedSend.sendId) ||
                  useWorkstreamDrafts.getState().pendingSends[w.name] !== savedSend
                )
                  return;
                useWorkstreamDrafts.setState((s) => ({
                  pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
                    [w.name]: null,
                  }),
                }));
                setError(false);
                setLostAttachments(false);
              }}
            >
              <T>Discard retry</T>
            </Button>
          </div>
        ) : null}
        {pending ? (
          <section className="rounded-lg border bg-card p-3 text-sm">
            <strong>
              <T>Routing…</T>
            </strong>
            <p className="line-clamp-2 whitespace-pre-wrap">{pending.text}</p>
            <div className="flex gap-2">
              {pending.previews.map((src) => (
                <img
                  key={src}
                  src={src}
                  alt={gt`Attached image`}
                  className="size-12 rounded object-cover"
                />
              ))}
            </div>
          </section>
        ) : null}
        {(showMore ? visibleReceipts : visibleReceipts.slice(0, 2)).map((receipt) => (
          <WorkstreamReceiptCard
            key={receipt.sendId}
            receipt={receipt}
            live={receipt === receipts.find((r) => r.threadId === receipt.threadId)}
            autoOpen={receipt.sendId === startedHere}
            dismiss={() =>
              useWorkstreamDrafts.setState((s) => ({
                dismissedSends: dictionary<readonly string[]>(s.dismissedSends, {
                  [w.name]: [...(s.dismissedSends[w.name] ?? []), receipt.sendId].slice(-100),
                }),
              }))
            }
          />
        ))}
        {!showMore && visibleReceipts.length > 2 ? (
          <Button size="sm" variant="ghost" onClick={() => setShowMore(true)}>
            <T>Show more</T>
          </Button>
        ) : null}
      </div>
      {visibleReceipts.length > 1 ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            useWorkstreamDrafts.setState((s) => ({
              dismissedSends: dictionary<readonly string[]>(s.dismissedSends, {
                [w.name]: [
                  ...new Set([
                    ...(s.dismissedSends[w.name] ?? []),
                    ...receipts.map((r) => r.sendId),
                  ]),
                ].slice(-100),
              }),
            }))
          }
        >
          <T>Dismiss all</T>
        </Button>
      ) : null}
      {draftReady && access.canOperate && !available ? (
        <p role="status" className="text-xs text-muted-foreground">
          {(target.type === "auto" || target.type === "lead") &&
          machineStatus &&
          !machineStatus.mode
            ? gt`Update this server to use Auto and Ask lead. You can choose a thread or start new work.`
            : target.type === "auto" && machineStatus?.mode
              ? gt`Auto needs an available organizer. Choose the lead, a thread or new work.`
              : gt`Destination unavailable. Choose another destination to send.`}
        </p>
      ) : null}
      {(draftReady || needsChoice) && access.canOperate ? (
        <WorkstreamThreadOpenContext.Consumer>
          {(beside) => (
            <Select<string>
              key={machine}
              disabled={needsChoice && !!pending}
              value={
                needsChoice
                  ? null
                  : target.type !== "thread"
                    ? target.type
                    : selectedMember
                      ? threadKey(selectedMember)
                      : null
              }
              onValueChange={(value) => {
                if (!value) return;
                const member = w.threads.find((t) => threadKey(t) === value);
                if (!member && value !== "lead" && value !== "new" && value !== "auto") return;
                if (member && (member.environmentId !== machine || member.waiting)) {
                  (beside ?? open)(scopeThreadRef(member.environmentId, member.threadId));
                  return;
                }
                const shell = member
                  ? data.shells.find((s) => s.environmentId === machine && s.id === member.threadId)
                  : null;
                const next = member
                  ? {
                      type: "thread" as const,
                      threadId: member.threadId,
                      environmentId: member.environmentId,
                      ...(shell?.modelSelection ? { loadedModel: shell.modelSelection } : {}),
                      ...(shell ? { loadedRuntimeMode: shell.runtimeMode } : {}),
                    }
                  : value === "lead"
                    ? { type: "lead" as const }
                    : value === "new"
                      ? { type: "new" as const }
                      : { type: "auto" as const };
                if (needsChoice) void initializeDraft(machine, next);
                else if (draftId) selectTarget(next, draftId);
              }}
            >
              <SelectTrigger size="xs" variant="ghost" aria-label={destinationLabel}>
                <SelectValue>
                  {needsChoice
                    ? destinationLabel
                    : target.type === "thread"
                      ? gt`Send to: ${{ title: selectedMember?.title ?? gt`Thread` }}`
                      : target.type === "lead"
                        ? gt`Send to: Lead`
                        : target.type === "new"
                          ? gt`Send to: New thread`
                          : gt`Send to: Auto`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem
                  value="auto"
                  disabled={
                    !machineStatus?.mode || (needsChoice && machineStatus.state !== "ready")
                  }
                >
                  <T>Auto · answer, route or start work</T>
                </SelectItem>
                <SelectItem value="lead" disabled={!machineStatus?.mode}>
                  <T>Ask lead · answer only</T>
                </SelectItem>
                {w.threads
                  .filter((t) => !t.settledAt && !t.snoozed)
                  .map((t) => (
                    <SelectItem key={threadKey(t)} value={threadKey(t)}>
                      {t.title} ·{" "}
                      {t.environmentId !== machine ? (
                        gt`On ${{ machine: data.environments.presentationById.get(t.environmentId)?.entry.target.label ?? "Mac" }} · Open`
                      ) : t.waiting ? (
                        gt`Answer · Open`
                      ) : t.working ? (
                        gt`Working`
                      ) : t.failed ? (
                        gt`Failed`
                      ) : t.reply ? (
                        data.now - Date.parse(t.updatedAt) < 60_000 ? (
                          gt`Replied just now`
                        ) : (
                          <ReplyAge time={t.updatedAt} />
                        )
                      ) : (
                        gt`Idle`
                      )}
                    </SelectItem>
                  ))}
                <SelectItem value="new">
                  <T>New thread · new worktree</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          )}
        </WorkstreamThreadOpenContext.Consumer>
      ) : null}
    </div>
  );
  const openFullThread = (ref: ScopedThreadRef) => {
    if (
      data.environments.presentationById.get(ref.environmentId)?.connection.phase === "connected" ||
      !machine
    )
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    else
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams({ ...ref, viaEnvironmentId: machine }),
      });
  };
  const openFull = () => {
    if (lead) openFullThread(lead);
  };
  const chat =
    draftReady && access.canOperate && draft && machine && draftId ? (
      <WorkstreamFullThreadContext value={openFull}>
        <div data-side-chat-pane className="flex min-h-0 flex-1 flex-col">
          <BackgroundThreadContext value>
            <ComposerHandleContext value={null}>
              <ChatView
                environmentId={machine}
                threadId={draft.threadId}
                draftId={draftId}
                routeKind="draft"
                embedded={{
                  hostRef: scopeThreadRef(machine, draft.threadId),
                  openToolDiff: openFull,
                  runShellCommand: openFull,
                }}
                composerTop={returns}
                redirectSend={redirectSend}
                redirectSendDisabledReason={
                  available
                    ? null
                    : gt`Destination unavailable. Choose another destination to send.`
                }
                redirectSendPreview={(message) => {
                  if (!message) {
                    const pendingSend = previewSend.current;
                    if (!pendingSend || pendingSend.environmentId !== machine) return;
                    previewSend.current = null;
                    sendsInFlight.delete(pendingSend.sendId);
                    if (
                      pendingSend === refusedSend.current &&
                      useWorkstreamDrafts.getState().pendingSends[w.name] === pendingSend
                    ) {
                      useWorkstreamDrafts.setState((s) => ({
                        pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
                          [w.name]: null,
                        }),
                      }));
                      refusedSend.current = null;
                    }
                    return setPending(null);
                  }
                  const identity = workstreamSendIdentity(
                    {
                      environmentId: machine,
                      pending: useWorkstreamDrafts.getState().pendingSends[w.name],
                      target,
                      text: message.text,
                      attachments: message.composerAttachments,
                    },
                    newMessageId,
                  );
                  useWorkstreamDrafts.setState((s) => ({
                    pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
                      [w.name]: identity,
                    }),
                  }));
                  previewSend.current = identity;
                  sendsInFlight.add(identity.sendId);
                  setPending({ sendId: identity.sendId, ...message });
                }}
              />
            </ComposerHandleContext>
          </BackgroundThreadContext>
        </div>
      </WorkstreamFullThreadContext>
    ) : (
      <div className="p-4 text-sm text-muted-foreground">
        <p>
          {!machine
            ? gt`No machine is available.`
            : (access.reason ??
              (projectFailed
                ? gt`Couldn't open the composer project.`
                : legacyText
                  ? gt`Choose a destination for this saved draft on ${{ machine: access.label }}.`
                  : needsChoice
                    ? gt`Choosing a destination moves this draft and uploads any attachments to ${{ machine: access.label }}.`
                    : gt`Preparing composer…`))}
        </p>
        {unverified ? (
          <p role="alert" className="text-xs text-warning">
            <T>
              We couldn't verify delivery. Sending after the move could send this message twice.
            </T>
          </p>
        ) : null}
        {returns}
      </div>
    );
  return (
    <WorkstreamChatLayout
      chat={chat}
      overview={overview}
      fleetHeader={fleetHeader}
      openLead={lead ? openFull : undefined}
      tabs={tabs.map((t) => ({
        ...t,
        title: data.threads.find((m) => threadKey(m) === threadKey(t))?.title ?? gt`Thread`,
      }))}
      selected={selected}
      open={open}
      select={select}
      close={(key) => {
        setTabs(tabs.filter((t) => threadKey(t) !== key));
        if (selected === key) select("overview");
      }}
      renderThread={(ref) => (
        <WorkstreamFullThreadContext value={() => openFullThread(ref)}>
          <div className="flex justify-end border-b p-1">
            <Button size="sm" variant="ghost" onClick={() => openFullThread(ref)}>
              <T>Open thread</T>
            </Button>
          </div>
          <WorkflowThreadPane
            key={threadKey(ref)}
            viaEnvironmentId={machine ?? ref.environmentId}
            threadRef={ref}
          />
        </WorkstreamFullThreadContext>
      )}
    />
  );
}
