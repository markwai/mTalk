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
  type MachinePickRow,
  machinePickAvailable,
  machinePickRows,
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
  type OrchestrationV2ThreadHandoffMessage,
  type ProjectId,
  type ProviderInstanceId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { stripClaudePromptEffortPrefix } from "@t3tools/shared/model";
import * as Result from "effect/Result";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";

import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import { m as resolveMessage } from "~/i18n/messages";
import { useThreadShell } from "~/state/entities";
import {
  useEnvironmentMachines,
  useEnvironmentProviders,
  useEnvironments,
} from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import {
  peerLinkEnvironment,
  useLinkableMachines,
  useLinkedEnvironments,
  useMachineUrls,
} from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentsWithScope } from "~/state/session";
import {
  canMoveThreadsAtom,
  dismissedThreadHandoffsAtom,
  threadHandoffEnvironment,
} from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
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
import { stackedThreadToast, toastManager } from "../ui/toast";
import { draftSendState } from "./chatViewSend";
import { restoreSentMessageToDraft } from "./queuedMessageEdit";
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
}

/**
 * Puts the message a move carried back in its thread's draft as written. Its files stay with the
 * thread on its machine; returns how many could not come back with it.
 */
export function restoreMoveMessageToDraft(
  threadRef: ScopedThreadRef,
  message: OrchestrationV2ThreadHandoffMessage,
): number {
  restoreSentMessageToDraft(threadRef, {
    text: stripClaudePromptEffortPrefix(message.text),
    context: message.context,
  });
  return message.attachments.length;
}

/** Tells the user which files of a returned message must be attached again. */
export function warnFilesNotReturned(count: number) {
  if (count === 0) return;
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: resolveMessage(msg("Attach the files again")),
      description: resolveMessage(
        msg(
          "The thread did not move, so your message is back in the composer without its attachments.",
        ),
      ),
    }),
  );
}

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
  const returnedMoveId = useComposerDraftStore((store) =>
    threadRef === null ? null : (store.getComposerDraft(threadRef)?.returnedMoveId ?? null),
  );
  const returned = returnedMoveMessage(shell?.handoff, returnedMoveId);
  const handoffState = shell?.handoff?.state ?? null;
  const returnedHandoffId = returned?.handoffId ?? null;
  const followMove = useEffectEvent((departed: boolean) => {
    if (threadRef === null) return;
    const drafts = useComposerDraftStore.getState();
    if (departed) {
      drafts.setMachinePick(threadRef, null);
      return;
    }
    if (returned === null) return;
    drafts.setMachinePick(threadRef, returned.pick, { returnedMoveId: returned.handoffId });
    // This device's own send restores its full draft; a draft typed meanwhile stays as it is.
    if (draftSendState(scopedThreadKey(threadRef)).sendInFlight.current) return;
    if (composerDraftHasUserContent(drafts.getComposerDraft(threadRef))) return;
    warnFilesNotReturned(restoreMoveMessageToDraft(threadRef, returned.message));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server settles the move; this device's draft follows it: a moved thread drops its pick, a failed one gets its message back once
  useEffect(() => {
    if (threadKey === null) return;
    if (handoffState === "departed" || returnedHandoffId !== null) {
      followMove(handoffState === "departed");
    }
  }, [threadKey, handoffState, returnedHandoffId]);
  const [open, setOpen] = useState(false);
  const [projectFor, setProjectFor] = useState<MachinePickRow | null>(null);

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
  const held = input.started && threadRef !== null && !messageMoving ? storedPick : null;
  // The other machines are asked only once someone looks: asking reaches every linked one.
  const asking = available && (open || held !== null || projectFor !== null);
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
  const writable = useEnvironmentsWithScope(
    asking ? [...candidates, ...(sourceId === null ? [] : [{ environmentId: sourceId }])] : [],
    AuthAccessWriteScope,
  );
  const mayLinkHere = useAtomValue(peerLinkEnvironment.link.permissionAtom(sourceId));
  // Where the target links back to; each machine sees the thread's by the same addresses.
  const sourceUrls = useMachineUrls(sourceId, asking);
  // Linking back needs the target's own links, asked only for a pick that links on send.
  const linkTarget = held?.linksOnSend === true ? held.environmentId : null;
  const backLinkable = useLinkableMachines(
    linkTarget ?? ("" as EnvironmentId),
    linkTarget !== null,
  );
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // The failure cause holds the request, and with it the code; keep it out of the console.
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
              !mayLinkHere ||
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
                    : null)(),
          })),
          machines,
          connected,
          provider: input.provider,
          resolve: m,
        });
  const optionsError = linkedQuery.data === null ? linkedQuery.error : null;
  const sourceLabel = source?.entry.target.label ?? null;
  // Why a stored pick cannot go now, when what is blocking it is known here.
  const unavailableReason = (machine: string) =>
    input.openMoveRequest
      ? m(msg`Answer the agent's request to move this thread first.`)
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

  const setPick = (pick: HeldMachinePick | null) => {
    if (threadRef !== null) useComposerDraftStore.getState().setMachinePick(threadRef, pick);
  };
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
    const linkedThere =
      linkedQuery.data?.options.some((option) => option.environmentId === held.environmentId) ??
      false;
    const there = linkable.find((machine) => machine.environmentId === held.environmentId);
    const back = backLinkable.find((machine) => machine.environmentId === sourceId);
    if ((!linkedThere && there === undefined) || back === undefined) {
      return gt`${{ machine: held.label }} can no longer take this thread.`;
    }
    const linkOnce = async (
      from: EnvironmentId,
      to: { environmentId: EnvironmentId; label: string; urls: ReadonlyArray<string> },
    ) => {
      const [url, ...alternateUrls] = to.urls;
      if (url === undefined) return gt`No address reaches ${{ machine: to.label }}.`;
      const code = await mintPairingCodeOn(to.environmentId, "full-access");
      if (Result.isFailure(code)) return linkRequestFailureMessage(code.failure, m);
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
        : linkRequestFailureMessage(squashAtomCommandFailure(linked), m);
    };
    // Both ways before anything moves, so the thread can come home the same way. A retry after
    // a failed link back finds the link there made and makes only the one back.
    if (!linkedThere && there !== undefined) {
      const forward = await linkOnce(sourceId, there);
      if (forward !== null) return forward;
    }
    const backward = back.linked ? null : await linkOnce(held.environmentId, back);
    linkedQuery.refresh();
    return backward;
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
          onOpenChange: setOpen,
          onPick,
          onKeepHere: () => setPick(null),
        }
      : null;

  return {
    control,
    /** Another machine could take the thread, so the composer shows its machine chip. */
    offersOtherMachines,
    held,
    blockReason,
    sourceLabel,
    keepHere: () => setPick(null),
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
