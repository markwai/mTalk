import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  countTargetRepoMatches,
  type HeldMachinePick,
  heldPickNow,
  heldPickSendBlockReason,
  heldPickUnavailableReason,
  linkOnSendCandidates,
  linkPickOnSend,
  type MachinePickRow,
  machinePickAvailable,
  machinePickRows,
  type MoveSendOutcome,
  sendMoveWithMessage,
  strandedThreadForMove,
  strandedThreadMoveReason,
} from "@t3tools/client-runtime/machine-pick";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthAccessWriteScope,
  AuthSourceControlWriteScope,
  type ComposerContextRecord,
  type EnvironmentId,
  mcpClientScopes,
  type OrchestrationV2ThreadHandoffMessage,
  type PeerLinkSummary,
  type ProjectId,
  type ProviderInteractionMode,
  repositoryGroupingKeyOf,
  resolveEnvironmentMachineKind,
  type RuntimeMode,
  type ThreadHandoffOption,
  type ThreadHandoffSourceRepo,
  type ThreadHandoffTransferKind,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";
import { useEffect } from "react";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { useProject, useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import {
  peerLinkEnvironment,
  peerLinkListsAtom,
  useLinkableMachines,
  useLinkedEnvironments,
  useLinkedEnvironmentsRead,
  useMachineUrls,
} from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope, useEnvironmentsWithScopes } from "../../state/session";
import {
  dismissedThreadHandoffsAtom,
  threadHandoffEnvironment,
  useCanMoveThreads,
} from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { setComposerDraftMachinePick, useComposerDraft } from "../../state/use-composer-drafts";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { environmentServerConfigsAtom } from "../../state/server";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { fleetClonePreviewsAtom } from "../../mtalk/fleetState";
import { unfinishedProjectClonesByEnvironmentAtom } from "../../state/projectClones";

/** Linking on send makes full-access links both ways, so this app needs these on each machine. */
const LINK_ON_SEND_SCOPES = [AuthAccessWriteScope, ...mcpClientScopes("full-access")];

export type ComposerMachinePick = ReturnType<typeof useComposerMachinePick>;

const NO_THREAD_DETAIL = Atom.make(null).pipe(Atom.withLabel("machine-pick:no-thread"));

/**
 * A started thread's machine, picked in the composer like its model: held in the thread's draft
 * until the next message, which moves the thread there and runs on it. `listing` asks the other
 * machines now, for the picker; otherwise they are asked only while a pick is held.
 */
export function useComposerMachinePick(input: {
  readonly thread: EnvironmentThreadShell | null;
  /** The thread has started, so its machine is otherwise fixed. */
  readonly started: boolean;
  readonly listing: boolean;
}) {
  const m = useMessages();
  const thread = input.thread;
  // An agent's move card is waiting in the thread: it is answered first.
  const openMoveRequest = useAtomValue(
    thread === null
      ? NO_THREAD_DETAIL
      : environmentThreadDetails.threadAtom(scopeThreadRef(thread.environmentId, thread.id)),
    (detail) =>
      detail?.projection.turnItems.some(
        (item) => item.type === "handoff_request" && item.handoffStatus === "pending",
      ) === true,
  );
  const sourceId = thread?.environmentId ?? null;
  const sourceProject = useProject(
    thread === null ? null : { environmentId: thread.environmentId, projectId: thread.projectId },
  );
  const allProjects = useProjects();
  const threadKey = thread === null ? null : scopedThreadKey(thread.environmentId, thread.id);
  const draft = useComposerDraft(threadKey);
  const { environments } = useEnvironments();
  // Providers come with the full server config, which the environment list does not carry.
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const canMove = useCanMoveThreads(sourceId);
  const canAutoClone = useEnvironmentScope(sourceId, AuthSourceControlWriteScope);
  const dismissed = useAtomValue(dismissedThreadHandoffsAtom);
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const queuedThreadKeys = useQueuedThreadKeys();
  const outboxWaiting = threadKey !== null && queuedThreadKeys.has(threadKey);
  const source = environments.find((environment) => environment.environmentId === sourceId);
  const sourceLabel = source?.label ?? null;
  const sourceConnected = source?.connection.phase === "connected";
  const handoff = thread?.handoff ?? null;
  const failureDismissed = handoff?.state === "failed" && dismissed.has(handoff.handoffId);

  const available =
    input.started &&
    thread !== null &&
    machinePickAvailable({
      canMove,
      sourceConnected,
      archived: thread.archivedAt != null,
      linkOrigin: thread.linkOrigin,
      sideChat: thread.lineage.sideChat === true,
      subagent: thread.lineage.relationshipToParent === "subagent",
      handoff,
      failureDismissed,
      openMoveRequest,
    });
  // While a message is moving the thread, or once it has moved, the move's own notices show where.
  const settledElsewhere =
    handoff?.state === "departing" ||
    handoff?.state === "departed" ||
    (handoff?.state === "pending" && handoff.message !== undefined);
  // A stored pick holds the next message even when the chip cannot open, so it never runs here.
  const pick = input.started && !settledElsewhere ? (draft.machinePick ?? null) : null;
  const departed = handoff?.state === "departed";
  const storesPick = draft.machinePick !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server settles the move: a thread that moved away drops this device's pick, as web's does
  useEffect(() => {
    if (departed && storesPick && threadKey !== null) setComposerDraftMachinePick(threadKey, null);
  }, [departed, storesPick, threadKey]);
  const asking = available && (input.listing || pick !== null);

  const selection = draft.modelSelection ?? thread?.modelSelection ?? null;
  const providerEntry = (
    sourceId === null ? undefined : serverConfigs.get(sourceId)
  )?.providers.find((provider) => provider.instanceId === selection?.instanceId);
  const linkedNames = useLinkedEnvironments(available ? sourceId : null);
  const optionsTarget =
    thread === null
      ? null
      : { environmentId: thread.environmentId, input: { threadId: thread.id } };
  const linkedQuery = useEnvironmentQuery(
    asking && optionsTarget !== null ? threadHandoffEnvironment.options(optionsTarget) : null,
  );
  const readOptions = useAtomQueryRunner(threadHandoffEnvironment.options, {
    refresh: true,
    reportFailure: false,
  });
  const linkable = useLinkableMachines(sourceId ?? ("" as EnvironmentId), false);
  const candidates = asking
    ? linkable.filter((machine) => machine.connected && !machine.connectOnly)
    : [];
  const writable = useEnvironmentsWithScopes(
    asking ? [...candidates, ...(sourceId === null ? [] : [{ environmentId: sourceId }])] : [],
    LINK_ON_SEND_SCOPES,
  );
  const sourceUrls = useMachineUrls(sourceId, asking);
  const offersLinks = (environmentId: EnvironmentId) =>
    offersLinkedEnvironments(
      environments.find((environment) => environment.environmentId === environmentId)?.serverConfig,
    );
  // Each machine's own links: one that already links back with less than full access is not
  // raised behind its owner's back.
  const listed = candidates
    .filter(
      (machine) =>
        sourceId !== null &&
        writable.has(sourceId) &&
        writable.has(machine.environmentId) &&
        offersLinks(machine.environmentId),
    )
    .map((machine) => machine.environmentId);
  const lists = useAtomValue(peerLinkListsAtom(listed.join("\n")));
  const sourceRepo = linkedQuery.data?.sourceRepo;
  const linkedEnvironmentIds = new Set(
    (linkedQuery.data?.options ?? []).map((option) => option.environmentId),
  );
  // Only unlinked targets need a direct preview RPC; linked targets already return authoritative
  // autoClone metadata from threadHandoffOptions.
  const previewIds =
    asking && sourceRepo !== undefined && !sourceRepo.subdirectory
      ? candidates
          .filter(
            (machine) =>
              !linkedEnvironmentIds.has(machine.environmentId) &&
              environments.find((env) => env.environmentId === machine.environmentId)?.serverConfig
                ?.environment.capabilities.threadHandoffAutoClone === true,
          )
          .map((machine) => machine.environmentId)
      : [];
  const previewKey =
    previewIds.length > 0 && sourceRepo !== undefined
      ? JSON.stringify({
          ids: previewIds,
          repository: sourceRepo.repository,
          remoteUrl: sourceRepo.remoteUrl,
        })
      : "";
  const clonePreviews = useAtomValue(fleetClonePreviewsAtom(previewKey));
  const unfinishedClonesByEnv = useAtomValue(
    unfinishedProjectClonesByEnvironmentAtom(
      asking ? candidates.map((machine) => machine.environmentId).join("\n") : "",
    ),
  );
  const clonePreviewFor = (environmentId: EnvironmentId) => {
    const idx = previewIds.indexOf(environmentId);
    if (idx < 0) return null;
    const entry = clonePreviews[idx];
    if (entry === undefined || entry._tag === "Initial") return "loading" as const;
    if (entry._tag === "Success") return entry.value;
    return "failed" as const;
  };
  const linkBack = (environmentId: EnvironmentId) => {
    const list = lists[listed.indexOf(environmentId)];
    if (list === undefined || list._tag !== "Success") return undefined;
    return list.value.links.find(
      (candidate: PeerLinkSummary) =>
        candidate.environmentId === sourceId && candidate.status !== "expired",
    );
  };
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // The failure cause holds the request, and with it the code; keep it out of the logs.
    reportFailure: false,
    reportDefect: false,
  });
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, {
    reportFailure: false,
    reportDefect: false,
  });

  const sourceGroupKey = sourceProject?.repositoryIdentity
    ? repositoryGroupingKeyOf(sourceProject.repositoryIdentity)
    : undefined;
  const connected = new Map(
    environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => {
        const unfinishedClones = unfinishedClonesByEnv.get(environment.environmentId);
        const { activeRepoMatches, archivedRepoMatches } = countTargetRepoMatches(
          allProjects,
          environment.environmentId,
          sourceGroupKey,
          unfinishedClones,
        );
        const config = serverConfigs.get(environment.environmentId);
        return [
          environment.environmentId,
          {
            movesWithMessage:
              environment.serverConfig?.environment.capabilities.threadMoveWithMessage === true,
            handoffNoProject:
              environment.serverConfig?.environment.capabilities.threadHandoffNoProject === true,
            handoffAutoClone:
              environment.serverConfig?.environment.capabilities.threadHandoffAutoClone === true,
            autoClonePreview: clonePreviewFor(environment.environmentId),
            activeRepoMatches,
            archivedRepoMatches,
            ...(unfinishedClones === undefined ? {} : { unfinishedClones }),
            providers: config?.providers ?? null,
          },
        ] as const;
      }),
  );
  const machines = new Map(
    environments.map((environment) => [
      environment.environmentId,
      resolveEnvironmentMachineKind(environment.serverConfig),
    ]),
  );
  const linksUnlessLinked = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.environment.capabilities.peerLinkUnlessLinked === true;
  const rowsFor = (
    data: {
      readonly options: ReadonlyArray<ThreadHandoffOption>;
      readonly transferKind?: ThreadHandoffTransferKind;
      readonly transferReason?: string;
      readonly scratchNotice?: string;
      readonly sourceRepo?: ThreadHandoffSourceRepo;
    } | null,
  ) =>
    !asking || source === undefined || data === null || selection === null
      ? null
      : machinePickRows({
          source: {
            environmentId: source.environmentId,
            label: source.label,
            machine: resolveEnvironmentMachineKind(source.serverConfig),
            movesWithMessage:
              source.serverConfig?.environment.capabilities.threadMoveWithMessage === true,
            handoffNoProject:
              source.serverConfig?.environment.capabilities.threadHandoffNoProject === true,
            handoffAutoClone:
              source.serverConfig?.environment.capabilities.threadHandoffAutoClone === true,
          },
          linked: data.options,
          ...(data.transferKind === undefined ? {} : { transferKind: data.transferKind }),
          ...(data.transferReason === undefined ? {} : { transferReason: data.transferReason }),
          ...(data.scratchNotice === undefined ? {} : { scratchNotice: data.scratchNotice }),
          ...(data.sourceRepo === undefined ? {} : { sourceRepo: data.sourceRepo }),
          canAutoClone,
          unlinked: linkOnSendCandidates({
            candidates,
            sourceId: source.environmentId,
            sourceUrls,
            linksUnlessLinked,
            offersLinks,
            mayLink: (environmentId) =>
              writable.has(source.environmentId) && writable.has(environmentId),
            linkBackAccess: (environmentId) => linkBack(environmentId)?.access,
          }),
          machines,
          connected,
          provider: {
            instanceId: selection.instanceId,
            label: providerEntry ? resolveProviderInstanceDisplayName(providerEntry) : "",
            model: selection.model,
          },
          resolve: m,
        });
  const rows = rowsFor(linkedQuery.data ?? null);
  const held = heldPickNow(pick, rows);
  const optionsError = linkedQuery.data === null ? linkedQuery.error : null;
  const unavailable = {
    openMoveRequest,
    handoff,
    failureDismissed,
    canMove,
    source:
      sourceLabel === null || sourceId === null
        ? null
        : { label: sourceLabel, offersLinks: offersLinks(sourceId) },
  };
  // This app cannot take back a failed move's message, and moving again would replace it.
  const keptMessage = handoff?.state === "failed" && handoff.message !== undefined;
  const blockFor = (
    candidate: HeldMachinePick | null,
    answered: ReadonlyArray<MachinePickRow> | null,
    error: string | null,
  ) =>
    heldPickSendBlockReason(
      {
        held: candidate,
        rows: answered,
        available,
        unavailable,
        optionsError: error,
        device: { sourceConnected, outboxWaiting },
        keepsFailedMessage: true,
      },
      m,
    );
  const blockReason = blockFor(held, rows, optionsError);
  /**
   * Why the held pick cannot go now. A reason from the machines' answer may be stale (one that
   * was off is back), so it is asked afresh once before refusing; any other reason holds at once.
   */
  const blockReasonNow = async (): Promise<string | null> => {
    if (
      blockReason === null ||
      !available ||
      !sourceConnected ||
      outboxWaiting ||
      keptMessage ||
      optionsTarget === null
    ) {
      return blockReason;
    }
    const fresh = await readOptions(optionsTarget);
    if (fresh._tag === "Failure") return formatEnvironmentQueryError(fresh.cause, m);
    const freshRows = rowsFor(fresh.value);
    return blockFor(heldPickNow(pick, freshRows), freshRows, null);
  };
  /** Why the chip offers no machines now, for a picker left open as that changed. */
  const unavailableReason = available
    ? null
    : !sourceConnected
      ? m(msg("Connect to move this thread."))
      : heldPickUnavailableReason({ ...unavailable, machine: null }, m);

  // The machines the picked one can read threads on; unknown while this app cannot ask it.
  const targetId = held?.environmentId ?? null;
  const { names: targetLinks, known: targetKnown } = useLinkedEnvironmentsRead(targetId);
  /** Why a thread chip in the message cannot go with it to the picked machine. */
  const strandedThreadReason = (
    text: string,
    records: ReadonlyArray<ComposerContextRecord>,
  ): string | null => {
    if (held === null || sourceId === null) return null;
    const stranded = strandedThreadForMove({
      text,
      records,
      sourceId,
      pick: held,
      targetLinks,
      targetLinksKnown: targetKnown,
    });
    if (stranded === null) return null;
    const owner =
      environments.find(
        (environment) => environment.environmentId === stranded.thread.environmentId,
      )?.label ?? null;
    return strandedThreadMoveReason(stranded, { pick: held.label, owner }, m);
  };

  const setPick = (next: HeldMachinePick | null) => {
    if (threadKey !== null) setComposerDraftMachinePick(threadKey, next);
  };
  const pickRow = (row: MachinePickRow, projectId: ProjectId | null, scratch = false) =>
    setPick(
      row.current
        ? null
        : {
            environmentId: row.environmentId,
            label: row.label,
            ...(projectId === null ? {} : { projectId }),
            ...(scratch || row.targetScratch === true ? { scratch: true as const } : {}),
            ...(row.conversationOnly === true ? { conversationOnly: true as const } : {}),
            ...(projectId === null && !scratch && row.autoClone !== undefined
              ? { autoClone: true as const }
              : {}),
            ...(row.linksOnSend ? { linksOnSend: true as const } : {}),
          },
    );

  /** Links both machines with full access when the pick needs it; resolves to why not, or null. */
  const linkBeforeSend = async (): Promise<string | null> => {
    if (held === null || held.linksOnSend !== true || sourceId === null) return null;
    const failure = await linkPickOnSend({
      pick: held,
      source: { environmentId: sourceId, label: sourceLabel ?? "", urls: sourceUrls },
      there: linkable.find(
        (machine) => machine.environmentId === held.environmentId && machine.connected,
      ),
      mintCode: (environmentId) => mintPairingCodeOn(environmentId, "full-access"),
      link: (environmentId, request) => link({ environmentId, input: request }),
      unlink: (environmentId, request) => unlink({ environmentId, input: request }),
      resolve: m,
    });
    // The machines are asked again, so one now linked no longer reads as linked on send.
    linkedQuery.refresh();
    return failure;
  };

  const startMove = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const setRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, { reportFailure: false });
  const setInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  // Read fresh from the server: the shell this app holds can lag a failed start.
  const readThreadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });
  /**
   * Moves the thread to the held pick with `message`, linking first when the pick needs it, and
   * says how it stands (`moveSendOutcome`); `reason` says why when it is not moving.
   */
  const moveWithMessage = async (
    message: OrchestrationV2ThreadHandoffMessage,
    settings: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ): Promise<{ readonly outcome: MoveSendOutcome; readonly reason: string }> => {
    if (held === null || thread === null) {
      return { outcome: "failed", reason: m(msg("The thread could not be moved.")) };
    }
    const createdAt = new Date().toISOString();
    return sendMoveWithMessage({
      messageId: message.messageId,
      linkBeforeSend,
      // The draft's permission and plan modes ride the move, like its model.
      saveModes: [
        ...(settings.runtimeMode === thread.runtimeMode
          ? []
          : [
              () =>
                setRuntimeMode({
                  environmentId: thread.environmentId,
                  input: { threadId: thread.id, runtimeMode: settings.runtimeMode, createdAt },
                }),
            ]),
        ...(settings.interactionMode === thread.interactionMode
          ? []
          : [
              () =>
                setInteractionMode({
                  environmentId: thread.environmentId,
                  input: {
                    threadId: thread.id,
                    interactionMode: settings.interactionMode,
                    createdAt,
                  },
                }),
            ]),
      ],
      start: () =>
        startMove({
          environmentId: thread.environmentId,
          input: {
            threadId: thread.id,
            environmentId: held.environmentId,
            ...(held.projectId === undefined ? {} : { projectId: held.projectId }),
            ...(held.scratch === true ? { scratch: true } : {}),
            ...(held.conversationOnly === true ? { conversationOnly: true } : {}),
            ...(held.autoClone === true ? { autoClone: true } : {}),
            message,
          },
        }),
      read: () =>
        readThreadFamily({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        }).then((family) =>
          family._tag === "Success"
            ? (family.value.threads.find((candidate) => candidate.id === thread.id)?.handoff ??
              null)
            : undefined,
        ),
      resolve: m,
    });
  };

  const offersOtherMachines =
    available &&
    (linkedNames.size > 0 ||
      environments.some(
        (environment) =>
          environment.environmentId !== sourceId &&
          environment.connection.phase === "connected" &&
          offersLinkedEnvironments(environment.serverConfig),
      ));

  return {
    /** The chip opens the list of machines; otherwise it is the machine's name alone. */
    interactive: available && (offersOtherMachines || held !== null),
    rows,
    transferKind: linkedQuery.data?.transferKind,
    scratchNotice: linkedQuery.data?.scratchNotice,
    error: optionsError,
    retry: linkedQuery.refresh,
    held,
    sourceLabel,
    sourceMachine: resolveEnvironmentMachineKind(source?.serverConfig ?? null),
    blockReason,
    blockReasonNow,
    unavailableReason,
    /** A failed move still holds its message, so a move-send is refused until it comes back. */
    keptMessage,
    strandedThreadReason,
    moveWithMessage,
    pickRow,
    keepHere: () => setPick(null),
  };
}
