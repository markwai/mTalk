import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  linkRequestFailureMessage,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import {
  type HeldMachinePick,
  heldMachinePickBlockReason,
  type LinkBlock,
  linkBothWays,
  type MachinePickRow,
  machinePickAvailable,
  machinePickRows,
  restrictedLinkBackReason,
  returnedMoveMessage,
} from "@t3tools/client-runtime/machine-pick";
import { threadAwaitsAdoption } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type EnvironmentId,
  mcpClientScopes,
  type OrchestrationV2ThreadHandoff,
  type PeerLinkSummary,
  type ProjectId,
  type ProviderInstanceId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useThreadShell } from "~/state/entities";
import { environmentIdsKey } from "~/state/environmentAtomList";
import {
  useEnvironmentMachines,
  useEnvironmentProviders,
  useEnvironments,
} from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import {
  peerLinkEnvironment,
  peerLinkListsAtom,
  useLinkableMachines,
  useLinkedEnvironments,
  useMachineUrls,
} from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentsWithScopes } from "~/state/session";
import {
  canMoveThreadsAtom,
  dismissedThreadHandoffsAtom,
  threadHandoffEnvironment,
} from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { draftSendState } from "./chatViewSend";
import { restoreMoveMessageToDraft, warnReturnedMessage } from "./restoreMoveMessage";
import { useHandoffProject } from "./useHandoffProject";

/** What the composer's machine control shows and does on a started thread. */
export interface MachinePickControl {
  /** Null while the machines are still being asked, or when asking failed. */
  readonly rows: ReadonlyArray<MachinePickRow> | null;
  /** Why the machines could not be asked; `retry` asks again. */
  readonly error: string | null;
  readonly retry: () => void;
  readonly picked: EnvironmentId | null;
  readonly pickedLabel: string | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPick: (environmentId: EnvironmentId) => void;
  /** Clears the pick, whether or not the machines have answered. */
  readonly onKeepHere: () => void;
  /** Steps the pick to the next machine; before the machines answer, once they do. */
  readonly cycle: () => void;
}

/** Linking on send makes full-access links both ways, so this device needs these on each. */
export const LINK_ON_SEND_SCOPES = [AuthAccessWriteScope, ...mcpClientScopes("full-access")];

/**
 * A started thread's machine, picked in the composer like its model: held in the thread's draft
 * until the next message, which moves the thread there and runs on it.
 */
export function useComposerMachinePick(input: {
  readonly threadRef: ScopedThreadRef | null;
  /** The thread has started, so its machine label is otherwise locked. */
  readonly started: boolean;
  /** The provider and model the next message runs on, and what to call the provider. */
  readonly provider: {
    readonly instanceId: ProviderInstanceId;
    readonly label: string;
    readonly model?: string;
  };
  /** An agent's move card is waiting in the thread. */
  readonly openMoveRequest: boolean;
  /**
   * The move as the open thread's own projection has it, with the message it carries; the
   * shell sent to every client says only that it carries one. Null until the thread loads.
   */
  readonly handoff: OrchestrationV2ThreadHandoff | null | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const threadRef = input.threadRef;
  const sourceId = threadRef?.environmentId ?? null;
  const threadKey = threadRef === null ? null : scopedThreadKey(threadRef);
  const shell = useThreadShell(threadRef);
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const machines = useEnvironmentMachines();
  const canMove = useAtomValue(canMoveThreadsAtom(sourceId ?? ("" as EnvironmentId)));
  const dismissed = useAtomValue(dismissedThreadHandoffsAtom);
  const storedPick = useComposerDraftStore((store) =>
    threadRef === null ? null : (store.getComposerDraft(threadRef)?.machinePick ?? null),
  );
  const detailHandoff = input.handoff;
  const returned = returnedMoveMessage(detailHandoff);
  const handoffState = shell?.handoff?.state ?? null;
  const returnedMessageId = returned?.message.messageId ?? null;
  const cancelMove = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const followMove = useEffectEvent((departed: boolean) => {
    if (threadRef === null) return;
    const drafts = useComposerDraftStore.getState();
    if (departed) {
      drafts.forgetThreadMove(threadRef);
      return;
    }
    if (returned === null) return;
    // This device's own send restores its whole draft and records the message itself.
    if (draftSendState(scopedThreadKey(threadRef)).sendInFlight.current) return;
    // Checked against what already came back when this runs, so it comes back once.
    const restored = restoreMoveMessageToDraft(threadRef, returned.message);
    // This device holds the message now, restored here or earlier, so the thread can let it go.
    void cancelMove({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        handoffId: returned.handoffId,
        messageId: returned.message.messageId,
      },
    });
    if (restored === null) return;
    // A pick this device holds is its own; a failed move only fills an empty one.
    if (drafts.getComposerDraft(threadRef)?.machinePick === undefined) {
      drafts.setMachinePick(threadRef, returned.pick);
    }
    warnReturnedMessage(restored);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server settles the move; this device's draft follows it: a moved thread drops its pick, a failed one gives its message back once
  useEffect(() => {
    if (threadKey === null) return;
    if (handoffState === "departed" || returnedMessageId !== null) {
      followMove(handoffState === "departed");
    }
  }, [threadKey, handoffState, returnedMessageId]);
  const [open, setOpen] = useState(false);
  // A project to choose, and a step asked for before the machines answered (the picker that asks
  // them is open meanwhile). ChatView stays mounted across threads, so both belong to the thread
  // they were asked on and go when another one shows.
  const [requests, setRequests] = useState<{
    readonly threadKey: string | null;
    readonly projectFor: MachinePickRow | null;
    /** A new object per request, so the answer applies it once. */
    readonly cycle: object | null;
  }>({ threadKey, projectFor: null, cycle: null });
  if (requests.threadKey !== threadKey) {
    setRequests({ threadKey, projectFor: null, cycle: null });
  }
  const projectFor = requests.threadKey === threadKey ? requests.projectFor : null;
  const setProjectFor = (row: MachinePickRow | null) =>
    setRequests((current) => ({ ...current, projectFor: row }));
  const requestCycle = (cycle: object | null) => setRequests((current) => ({ ...current, cycle }));
  const cycleApplied = useRef<object | null>(null);

  const source = environments.find((environment) => environment.environmentId === sourceId);
  const available =
    input.started &&
    threadRef !== null &&
    shell !== null &&
    machinePickAvailable({
      canMove,
      sourceConnected: source?.connection.phase === "connected",
      archived: shell.archivedAt != null,
      awaitingAdoption: threadAwaitsAdoption(shell),
      sideChat: shell.lineage?.sideChat === true,
      subagent: shell.lineage?.relationshipToParent === "subagent",
      handoff: shell.handoff,
      failureDismissed: shell.handoff?.state === "failed" && dismissed.has(shell.handoff.handoffId),
      openMoveRequest: input.openMoveRequest,
    });
  // While a message is moving the thread, the move's own notices show where it goes.
  const handoff = shell?.handoff;
  const messageMoving =
    handoff?.state === "departing" ||
    (handoff?.state === "pending" && handoff.message !== undefined);
  // A stored pick holds the next send even when the control cannot show, so it never runs here.
  const pick = input.started && threadRef !== null && !messageMoving ? storedPick : null;
  // The other machines are asked only once someone looks: asking reaches every linked one.
  const asking = available && (open || pick !== null || projectFor !== null);
  const linkedNames = useLinkedEnvironments(available ? sourceId : null);
  const linkedQuery = useEnvironmentQuery(
    asking && threadRef !== null
      ? threadHandoffEnvironment.options({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  );
  // Which machines are linked comes from the move options; nothing else lists the links.
  const linkable = useLinkableMachines(sourceId ?? ("" as EnvironmentId), false);
  const candidates = asking
    ? linkable.filter((machine) => machine.connected && !machine.connectOnly)
    : [];
  // Linking on send mints a full-access code on each machine and links on each.
  const writable = useEnvironmentsWithScopes(
    asking ? [...candidates, ...(sourceId === null ? [] : [{ environmentId: sourceId }])] : [],
    LINK_ON_SEND_SCOPES,
  );
  // Where the target links back to; each machine sees the thread's by the same addresses.
  const sourceUrls = useMachineUrls(sourceId, asking);
  // Each machine's own links: one that already links back with less than full access is not
  // raised behind its owner's back.
  const listed = candidates
    .filter(
      (machine) =>
        sourceId !== null &&
        writable.has(sourceId) &&
        writable.has(machine.environmentId) &&
        offersLinkedEnvironments(
          environments.find((environment) => environment.environmentId === machine.environmentId)
            ?.serverConfig,
        ),
    )
    .map((machine) => machine.environmentId);
  const lists = useAtomValue(peerLinkListsAtom(environmentIdsKey(listed)));
  const linkBack = (environmentId: EnvironmentId) => {
    const list = lists[listed.indexOf(environmentId)];
    if (list === undefined || list._tag !== "Success") return undefined;
    return list.value.links.find(
      (candidate: PeerLinkSummary) =>
        candidate.environmentId === sourceId && candidate.status !== "expired",
    );
  };
  // Linking on send decides on both machines' links as they are at send.
  const readLinks = useAtomQueryRunner(peerLinkEnvironment.list, {
    reportFailure: false,
    refresh: true,
  });
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, {
    reportFailure: false,
    reportDefect: false,
  });

  const connected = new Map(
    environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => [
        environment.environmentId,
        {
          movesWithMessage:
            environment.serverConfig?.environment.capabilities.threadMoveWithMessage === true,
          providers: providersByEnvironment.get(environment.environmentId) ?? null,
        },
      ]),
  );
  const offersLinks = (environmentId: EnvironmentId) =>
    offersLinkedEnvironments(
      environments.find((environment) => environment.environmentId === environmentId)?.serverConfig,
    );
  const rows =
    !asking || source === undefined || linkedQuery.data === null
      ? null
      : machinePickRows({
          source: {
            environmentId: source.environmentId,
            label: source.entry.target.label,
            machine: machines.get(source.environmentId) ?? "server",
            movesWithMessage:
              source.serverConfig?.environment.capabilities.threadMoveWithMessage === true,
          },
          linked: linkedQuery.data.options,
          // Linking both ways needs this device to link on each machine, and each to reach the other.
          unlinked: candidates.map((machine) => ({
            environmentId: machine.environmentId,
            label: machine.label,
            machine: machine.machine,
            blocked: ((): LinkBlock | null =>
              sourceId === null ||
              !writable.has(sourceId) ||
              !writable.has(machine.environmentId) ||
              !offersLinks(sourceId) ||
              !offersLinks(machine.environmentId)
                ? "permission"
                : machine.urls.length === 0
                  ? "no-address"
                  : sourceUrls.length === 0
                    ? "no-address-back"
                    : (linkBack(machine.environmentId)?.access ?? "full-access") !== "full-access"
                      ? "restricted-back"
                      : null)(),
          })),
          machines,
          connected,
          provider: input.provider,
          resolve: m,
        });
  // A pick made to link on send whose machine has been linked since moves as a linked one does.
  const heldRow = rows?.find((row) => row.environmentId === pick?.environmentId);
  const held: HeldMachinePick | null =
    pick?.linksOnSend === true && heldRow !== undefined && !heldRow.linksOnSend
      ? (({ linksOnSend: _linksOnSend, ...linked }) => linked)(pick)
      : pick;
  const optionsError = linkedQuery.data === null ? linkedQuery.error : null;
  const sourceLabel = source?.entry.target.label ?? null;
  // Why a stored pick cannot go now, when what is blocking it is known here.
  const unavailableReason = (machine: string) =>
    input.openMoveRequest
      ? m(msg`Answer the agent's request to move this thread first.`)
      : handoff?.state === "pending" || handoff?.state === "departing"
        ? m(msg`A move to ${{ machine: handoff.label }} is already waiting.`)
        : handoff?.state === "failed" &&
            handoff.message === undefined &&
            !dismissed.has(handoff.handoffId)
          ? m(msg`Dismiss the notice of the move that failed first.`)
          : !canMove && sourceLabel !== null && sourceId !== null
            ? offersLinks(sourceId)
              ? m(msg`This app may not move threads on ${{ machine: sourceLabel }}.`)
              : m(msg`Linked environments is off on ${{ via: sourceLabel }}`)
            : m(msg`${{ machine }} can no longer take this thread.`);
  const blockReason =
    held === null
      ? null
      : !available
        ? unavailableReason(held.label)
        : asking && optionsError !== null
          ? optionsError
          : heldMachinePickBlockReason(held, rows, m);

  const setPick = (next: HeldMachinePick | null) => {
    if (threadRef !== null) useComposerDraftStore.getState().setMachinePick(threadRef, next);
  };
  const keepHere = () => setPick(null);
  const pickRow = (row: MachinePickRow, projectId: ProjectId | null) =>
    setPick({
      environmentId: row.environmentId,
      label: row.label,
      ...(projectId === null ? {} : { projectId }),
      ...(row.linksOnSend ? { linksOnSend: true } : {}),
    });
  const onPick = (environmentId: EnvironmentId) => {
    // The thread's own machine clears the pick even before the others answer.
    if (environmentId === sourceId) return setPick(null);
    const row = rows?.find((candidate) => candidate.environmentId === environmentId);
    if (row === undefined || row.reason !== null) return;
    if (row.projectSelectionRequired && row.projectId === null) return setProjectFor(row);
    pickRow(row, row.projectId);
  };

  /** Links both machines with full access when the pick needs it; resolves to why not, or null. */
  const linkBeforeSend = async (): Promise<string | null> => {
    if (held === null || held.linksOnSend !== true || sourceId === null) return null;
    // Linking reads and writes on both machines, so it needs this app connected to each.
    const there = linkable.find(
      (machine) => machine.environmentId === held.environmentId && machine.connected,
    );
    if (there === undefined) return gt`${{ machine: held.label }} can no longer take this thread.`;
    const couldNotLink = gt`Could not link these machines. Try again.`;
    const failureMessage = (failure: unknown) =>
      typeof failure === "object" &&
      failure !== null &&
      "_tag" in failure &&
      failure._tag === "PeerPairingCodeError"
        ? "reason" in failure && failure.reason === "not_allowed"
          ? gt`This device cannot link these machines.`
          : couldNotLink
        : linkRequestFailureMessage(failure, m, couldNotLink);
    const linkOnce = async (
      from: EnvironmentId,
      to: { environmentId: EnvironmentId; label: string; urls: ReadonlyArray<string> },
    ) => {
      const [url, ...alternateUrls] = to.urls;
      if (url === undefined) return gt`No address reaches ${{ machine: to.label }}.`;
      const code = await mintPairingCodeOn(to.environmentId, "full-access");
      if (Result.isFailure(code)) return failureMessage(code.failure);
      const linked = await link({
        environmentId: from,
        input: {
          url,
          ...(alternateUrls.length === 0 ? {} : { alternateUrls }),
          pairingCode: code.success,
          access: "full-access",
          expectedEnvironmentId: to.environmentId,
          expectedLabel: to.label,
        },
      });
      if (linked._tag !== "Failure") return null;
      return isAtomCommandInterrupted(linked)
        ? gt`Linking was interrupted.`
        : failureMessage(squashAtomCommandFailure(linked));
    };
    /** One machine's links as they are now; why not, when they cannot be read. */
    const linksOn = async (environmentId: EnvironmentId, machine: string) => {
      const read = await readLinks({ environmentId, input: {} });
      if (read._tag === "Success") return read.value.links;
      const error = isAtomCommandInterrupted(read) ? null : squashAtomCommandFailure(read);
      return error instanceof Error && error.message !== ""
        ? error.message
        : gt`Could not read the links on ${{ machine }}. Try again.`;
    };
    const source = sourceLabel ?? "";
    // Both ways before anything moves, so the thread can come home the same way.
    const failure = await linkBothWays({
      readLinks: async () => {
        const [here, back] = await Promise.all([
          linksOn(sourceId, source),
          linksOn(held.environmentId, held.label),
        ]);
        if (typeof here === "string") return here;
        if (typeof back === "string") return back;
        const live = (link: PeerLinkSummary, to: EnvironmentId) =>
          link.environmentId === to && link.status !== "expired";
        return {
          linkedThere: here.some((link) => live(link, held.environmentId)),
          linkBack: back.find((link) => live(link, sourceId)) ?? null,
        };
      },
      restrictedBack: restrictedLinkBackReason({ source, machine: held.label }, m),
      linkThere: () => linkOnce(sourceId, there),
      linkBackNow: () =>
        linkOnce(held.environmentId, {
          environmentId: sourceId,
          label: source,
          urls: sourceUrls,
        }),
      unlinkThere: () =>
        unlink({ environmentId: sourceId, input: { environmentId: held.environmentId } }).then(
          (result) => result._tag !== "Failure",
        ),
      leftThere: (linkBackFailure) =>
        `${linkBackFailure} ${gt`A link from ${{ source }} to ${{ machine: held.label }} was left. Remove it in Settings → Connections on ${{ source }}.`}`,
    });
    linkedQuery.refresh();
    return failure;
  };

  const stepPick = (answered: ReadonlyArray<MachinePickRow>) => {
    const pickable = answered.filter((row) => row.current || row.reason === null);
    const index = pickable.findIndex(
      (row) => row.environmentId === (held?.environmentId ?? sourceId),
    );
    const next = pickable[(index + 1) % pickable.length];
    if (next) onPick(next.environmentId);
  };
  const answered = rows !== null;
  const stepWhenAnswered = useEffectEvent(() => {
    const requested = requests.threadKey === threadKey ? requests.cycle : null;
    if (requested === null || cycleApplied.current === requested || rows === null) return;
    cycleApplied.current = requested;
    stepPick(rows);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a step asked for before the other machines answered applies once their answer arrives
  useEffect(() => {
    if (answered) stepWhenAnswered();
  }, [answered]);
  const cycle = () => {
    if (rows === null) requestCycle({});
    else stepPick(rows);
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
  const control: MachinePickControl | null =
    available && (offersOtherMachines || held !== null)
      ? {
          rows,
          error: optionsError,
          retry: linkedQuery.refresh,
          picked: held?.environmentId ?? null,
          pickedLabel: held?.label ?? null,
          onOpenChange: (next) => {
            // Closing the picker before the machines answer drops a step asked for meanwhile.
            if (!next) requestCycle(null);
            setOpen(next);
          },
          onPick,
          onKeepHere: keepHere,
          cycle,
        }
      : null;

  return {
    /** The machine chip and picker; the composer shows the chip whenever this is set. */
    control,
    held,
    blockReason,
    sourceLabel,
    /** Clears the pick; the notice needs it also while the control is hidden. */
    keepHere,
    linkBeforeSend,
    projectDialog:
      projectFor === null || threadRef === null ? null : (
        <MachinePickProjectDialog
          threadRef={threadRef}
          row={projectFor}
          onClose={() => setProjectFor(null)}
          onChoose={(projectId) => {
            pickRow(projectFor, projectId);
            setProjectFor(null);
          }}
        />
      ),
  };
}

/** Asks which project the thread lands in, when its machine has none or several for it. */
function MachinePickProjectDialog(props: {
  readonly threadRef: ScopedThreadRef;
  readonly row: MachinePickRow;
  readonly onClose: () => void;
  readonly onChoose: (projectId: ProjectId) => void;
}): ReactNode {
  const gt = useGT();
  const project = useHandoffProject(
    props.threadRef,
    props.row.environmentId,
    true,
    false,
    props.row.projectChoices,
  );
  const machine = props.row.label;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`Move to ${{ machine }} on next send`}</DialogTitle>
          <DialogDescription>
            <T>Choose the project the thread continues in there.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {project.picker ??
            (project.clone ? null : (
              <p className="text-muted-foreground text-sm">
                {gt`No project on ${{ machine }} has this repository.`}
              </p>
            ))}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={!project.projectId && !project.clone}
            onClick={() => {
              if (project.projectId) props.onChoose(project.projectId);
              // The project is added there first; the pick is set once it is ready.
              else project.clone?.(props.onChoose);
            }}
          >
            {project.projectId || !project.clone ? gt`Use ${{ machine }}` : gt`Add project`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
