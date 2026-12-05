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
  type ProjectId,
  type ProviderInstanceId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";

import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import {
  markMoveMessageReturned,
  setHeldMachinePick,
  useHeldMachinePick,
  useReturnedMoveHandoffId,
} from "~/machinePickStore";
import { useThreadShell } from "~/state/entities";
import {
  useEnvironmentMachines,
  useEnvironmentProviders,
  useEnvironments,
} from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines, useLinkedEnvironments } from "~/state/peerLinks";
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
import { useHandoffProject } from "./useHandoffProject";

/** What the composer's machine control shows and does on a started thread. */
export interface MachinePickControl {
  /** Null while the machines are still being asked. */
  readonly rows: ReadonlyArray<MachinePickRow> | null;
  readonly picked: EnvironmentId | null;
  readonly pickedLabel: string | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPick: (environmentId: EnvironmentId) => void;
}

/**
 * A started thread's machine, picked in the composer like its model: held in this device's
 * draft until the next message, which moves the thread there and runs on it.
 */
export function useComposerMachinePick(input: {
  readonly threadRef: ScopedThreadRef | null;
  /** The thread has started, so its machine label is otherwise locked. */
  readonly started: boolean;
  /** The provider the next message runs on, and what to call it. */
  readonly provider: { readonly instanceId: ProviderInstanceId; readonly label: string };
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
  const storedPick = useHeldMachinePick(threadKey);
  const returned = returnedMoveMessage(shell?.handoff, useReturnedMoveHandoffId(threadKey));
  const handoffState = shell?.handoff?.state ?? null;
  const returnedHandoffId = returned?.handoffId ?? null;
  const followMove = useEffectEvent((key: string, departed: boolean) => {
    if (threadRef === null) return;
    if (departed) {
      setHeldMachinePick(key, null);
      return;
    }
    if (returned === null) return;
    markMoveMessageReturned(key, returned.handoffId);
    setHeldMachinePick(key, returned.pick);
    const drafts = useComposerDraftStore.getState();
    // A draft typed meanwhile, or one the failed send already restored, stays as it is.
    if (composerDraftHasUserContent(drafts.getComposerDraft(threadRef))) return;
    drafts.setPrompt(threadRef, returned.message.text);
    if (returned.message.attachments.length > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Attach the files again`,
          description: gt`The thread did not move, so your message is back in the composer without its attachments.`,
        }),
      );
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server settles the move; this device's draft follows it: a moved thread drops its pick, a failed one gets its message back once
  useEffect(() => {
    if (threadKey === null) return;
    if (handoffState === "departed" || returnedHandoffId !== null) {
      followMove(threadKey, handoffState === "departed");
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
  // A pick waits with its message while the thread moves; the move's own notices show it then.
  const held = available ? storedPick : null;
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
  const linkable = useLinkableMachines(sourceId ?? ("" as EnvironmentId), asking);
  const candidates = linkable.filter(
    (machine) => !machine.linked && machine.connected && !machine.connectOnly,
  );
  const writable = useEnvironmentsWithScope(
    [...candidates, ...(sourceId === null ? [] : [{ environmentId: sourceId }])],
    AuthAccessWriteScope,
  );
  const mayLinkHere = useAtomValue(peerLinkEnvironment.link.permissionAtom(sourceId));
  // Linking back is checked once a target is picked: each one is its own query there.
  const pickedTarget = held?.environmentId ?? projectFor?.environmentId ?? null;
  const backLinkable = useLinkableMachines(
    pickedTarget ?? ("" as EnvironmentId),
    pickedTarget !== null,
  );
  const mayLinkThere = useAtomValue(peerLinkEnvironment.link.permissionAtom(pickedTarget));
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
          unlinked: candidates.map((machine) => ({
            environmentId: machine.environmentId,
            label: machine.label,
            machine: machine.machine,
            blocked: ((): LinkBlock | null =>
              !mayLinkHere ||
              sourceId === null ||
              !writable.has(sourceId) ||
              !writable.has(machine.environmentId) ||
              !offersLinks(machine.environmentId)
                ? "permission"
                : machine.urls.length === 0
                  ? "no-address"
                  : null)(),
          })),
          machines,
          connected,
          provider: input.provider,
          resolve: m,
        });
  const heldRow =
    held === null ? undefined : rows?.find((row) => row.environmentId === held.environmentId);
  const blockReason =
    held === null
      ? null
      : (heldMachinePickBlockReason(held, rows, m) ??
        // Linking back needs this device to reach the thread's machine from there.
        (heldRow?.linksOnSend === true && !mayLinkThere
          ? m(msg("This device cannot link these machines."))
          : null));

  const setPick = (pick: HeldMachinePick | null) => {
    if (threadKey !== null) setHeldMachinePick(threadKey, pick);
  };
  const onPick = (environmentId: EnvironmentId) => {
    const row = rows?.find((candidate) => candidate.environmentId === environmentId);
    if (row === undefined || row.current) return setPick(null);
    if (row.reason !== null) return;
    if (row.projectSelectionRequired && row.projectId === null) return setProjectFor(row);
    setPick({
      environmentId,
      label: row.label,
      ...(row.projectId === null ? {} : { projectId: row.projectId }),
    });
  };

  /** Links both machines with full access when the pick needs it; resolves to why not, or null. */
  const linkBeforeSend = async (): Promise<string | null> => {
    if (held === null || heldRow?.linksOnSend !== true || sourceId === null) return null;
    const there = candidates.find((machine) => machine.environmentId === held.environmentId);
    const back = backLinkable.find((machine) => machine.environmentId === sourceId);
    if (there === undefined) return gt`${{ machine: held.label }} can no longer take this thread.`;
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
    const forward = await linkOnce(sourceId, there);
    if (forward !== null) return forward;
    // Back too, so the thread can come home the same way; one already linked stays as it is.
    if (back !== undefined && !back.linked) {
      const backward = await linkOnce(held.environmentId, back);
      if (backward !== null) return backward;
    }
    linkedQuery.refresh();
    return null;
  };

  const control: MachinePickControl | null = available
    ? {
        rows,
        picked: held?.environmentId ?? null,
        pickedLabel: held?.label ?? null,
        onOpenChange: setOpen,
        onPick,
      }
    : null;

  return {
    control,
    /** Another machine could take the thread, so the composer shows its machine chip. */
    offersOtherMachines:
      available &&
      (linkedNames.size > 0 ||
        environments.some(
          (environment) =>
            environment.environmentId !== sourceId &&
            environment.connection.phase === "connected" &&
            offersLinkedEnvironments(environment.serverConfig),
        )),
    held,
    blockReason,
    sourceLabel: source?.entry.target.label ?? null,
    keepHere: () => setPick(null),
    linkBeforeSend,
    projectDialog:
      projectFor === null || threadRef === null ? null : (
        <MachinePickProjectDialog
          threadRef={threadRef}
          row={projectFor}
          onClose={() => setProjectFor(null)}
          onChoose={(projectId) => {
            setPick({
              environmentId: projectFor.environmentId,
              label: projectFor.label,
              projectId,
            });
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
