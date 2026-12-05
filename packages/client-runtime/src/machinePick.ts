import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2ThreadShellHandoff,
  ProjectId,
  ProviderInstanceId,
  ThreadHandoffOption,
  ThreadHandoffProjectChoice,
} from "@t3tools/contracts";

/**
 * A machine the composer can move a started thread to with its next message, the way it picks
 * a model: held until that message, which moves the thread and runs there.
 */
export interface MachinePickRow {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  /** The thread's own machine; picking it keeps the thread here. */
  readonly current: boolean;
  /** Not linked yet: the two machines are linked both ways, with full access, at send. */
  readonly linksOnSend: boolean;
  /** Why it cannot take the thread now; null when it can. */
  readonly reason: string | null;
  readonly projectId: ProjectId | null;
  readonly projectSelectionRequired: boolean;
  readonly projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice>;
}

/** The pick a draft holds until its next message. */
export interface HeldMachinePick {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId?: ProjectId;
  /** Picked before the machines were linked: the send links them both ways first. */
  readonly linksOnSend?: true;
}

export interface MachinePickMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
}

/** What this client sees of a machine it is connected to; unknown for one it only reaches by link. */
export interface ConnectedMachineFacts {
  readonly movesWithMessage: boolean;
  readonly providers: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly enabled: boolean;
    readonly models?: ReadonlyArray<{ readonly slug: string }>;
  }> | null;
}

/**
 * Why this client cannot link a connected machine and the thread's both ways at send: it may
 * not link on one of them, one has no address the other can reach, or the machine already
 * links back with less than full access, which only its owner may raise.
 */
export type LinkBlock = "permission" | "no-address" | "no-address-back" | "restricted-back";

/** Why the machine's existing link back to the thread's machine keeps it from linking on send. */
export const restrictedLinkBackReason = (
  names: { readonly source: string; readonly machine: string },
  resolve: M = mFallback,
) =>
  resolve(
    msg`${{ machine: names.machine }} links to ${{ source: names.source }} with limited access. Give it full access in Settings → Connections on ${{ machine: names.machine }}.`,
  );

/**
 * The picker's rows: the thread's machine, the machines it is linked to (as its server says),
 * then machines this client is connected to that it can link at send. Rows that cannot take the
 * thread stay listed, greyed out with why.
 */
export function machinePickRows(input: {
  readonly source: MachinePickMachine & { readonly movesWithMessage: boolean };
  readonly linked: ReadonlyArray<ThreadHandoffOption>;
  readonly unlinked: ReadonlyArray<MachinePickMachine & { readonly blocked: LinkBlock | null }>;
  readonly machines: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly connected: ReadonlyMap<EnvironmentId, ConnectedMachineFacts>;
  /** The provider and model the thread's next message runs on, and what to call the provider. */
  readonly provider: {
    readonly instanceId: ProviderInstanceId;
    readonly label: string;
    readonly model?: string;
  };
  readonly resolve?: M;
}): ReadonlyArray<MachinePickRow> {
  const resolve = input.resolve ?? mFallback;
  const sourceTooOld = input.source.movesWithMessage
    ? null
    : resolve(msg`Update mTalk on ${{ machine: input.source.label }}`);
  const targetReason = (
    target: MachinePickMachine,
    movesWithMessage: boolean | undefined,
  ): string | null => {
    if (sourceTooOld !== null) return sourceTooOld;
    if (movesWithMessage !== true)
      return resolve(msg`Update mTalk on ${{ machine: target.label }}`);
    const providers = input.connected.get(target.environmentId)?.providers;
    // A machine reached only by link cannot be checked; the moved thread says if it fails there.
    if (providers == null) return null;
    const there = providers.find(
      (provider) => provider.instanceId === input.provider.instanceId && provider.enabled,
    );
    const model = input.provider.model;
    // A provider that lists its models there must list this one; one that lists none takes any.
    const missing =
      there === undefined
        ? input.provider.label.trim() || input.provider.instanceId
        : model !== undefined &&
            (there.models?.length ?? 0) > 0 &&
            !there.models!.some((candidate) => candidate.slug === model)
          ? model
          : null;
    if (missing !== null) {
      return resolve(
        msg`No ${{ provider: missing }} on ${{ machine: target.label }}. Switch model first.`,
      );
    }
    return null;
  };
  const linkedIds = new Set(input.linked.map((option) => option.environmentId));
  const linked = input.linked
    .filter((option) => option.environmentId !== input.source.environmentId)
    .map((option): MachinePickRow => {
      const target = {
        environmentId: option.environmentId,
        label: option.label,
        machine: input.machines.get(option.environmentId) ?? "server",
      };
      // A project still to choose is asked at pick time; any other reason greys it out.
      const blocked = option.reason !== null && option.projectSelectionRequired !== true;
      return {
        ...target,
        current: false,
        linksOnSend: false,
        reason: blocked
          ? option.reason
          : targetReason(
              target,
              option.moveWithMessage ?? input.connected.get(option.environmentId)?.movesWithMessage,
            ),
        projectId: option.projectId,
        projectSelectionRequired: option.projectSelectionRequired === true,
        ...(option.projectChoices === undefined ? {} : { projectChoices: option.projectChoices }),
      };
    });
  const unlinked = input.unlinked
    .filter(
      (machine) =>
        machine.environmentId !== input.source.environmentId &&
        !linkedIds.has(machine.environmentId),
    )
    .map((machine): MachinePickRow => ({
      environmentId: machine.environmentId,
      label: machine.label,
      machine: machine.machine,
      current: false,
      linksOnSend: true,
      reason:
        targetReason(machine, input.connected.get(machine.environmentId)?.movesWithMessage) ??
        (machine.blocked === "permission"
          ? resolve(msg("This device cannot link these machines."))
          : machine.blocked === "no-address"
            ? resolve(
                msg`${{ source: input.source.label }} has no address for ${{ machine: machine.label }}.`,
              )
            : machine.blocked === "no-address-back"
              ? resolve(
                  msg`${{ source: machine.label }} has no address for ${{ machine: input.source.label }}.`,
                )
              : machine.blocked === "restricted-back"
                ? restrictedLinkBackReason(
                    { source: input.source.label, machine: machine.label },
                    resolve,
                  )
                : null),
      projectId: null,
      projectSelectionRequired: true,
    }));
  return [
    {
      ...input.source,
      current: true,
      linksOnSend: false,
      reason: null,
      projectId: null,
      projectSelectionRequired: false,
    },
    ...linked,
    ...unlinked,
  ];
}

/** Why a held pick cannot move the thread now; the pick stays until the user changes it. */
export function heldMachinePickBlockReason(
  pick: HeldMachinePick,
  rows: ReadonlyArray<MachinePickRow> | null,
  resolve: M = mFallback,
): string | null {
  // Still asking the machines: the send waits for an answer rather than guessing.
  if (rows === null) return resolve(msg`Checking ${{ machine: pick.label }}…`);
  const row = rows.find((candidate) => candidate.environmentId === pick.environmentId);
  if (row === undefined || row.current) {
    return resolve(msg`${{ machine: pick.label }} can no longer take this thread.`);
  }
  if (row.reason !== null) return row.reason;
  if (row.projectSelectionRequired && pick.projectId === undefined && row.projectId === null) {
    return resolve(msg`Choose a project on ${{ machine: pick.label }}.`);
  }
  return null;
}

/** Whether a started thread can be offered another machine at all; otherwise the label stays locked. */
export function machinePickAvailable(input: {
  readonly canMove: boolean;
  readonly sourceConnected: boolean;
  readonly archived: boolean;
  /** Arrived over a limited link and not yet adopted here. */
  readonly awaitingAdoption: boolean;
  readonly sideChat: boolean;
  readonly subagent: boolean;
  readonly handoff: OrchestrationV2ThreadShellHandoff | null | undefined;
  /** Dismissed failures no longer hold the control. */
  readonly failureDismissed: boolean;
  /** An agent's move card is waiting for an answer. */
  readonly openMoveRequest: boolean;
}): boolean {
  const handoff = input.handoff;
  // A failed move that handed its message back is retried by sending; another holds the
  // control until its notice is dismissed.
  const moveUnresolved =
    handoff != null &&
    (handoff.state !== "failed" || (!input.failureDismissed && handoff.message === undefined));
  return (
    input.canMove &&
    input.sourceConnected &&
    !input.archived &&
    !input.awaitingAdoption &&
    !input.sideChat &&
    !input.subagent &&
    !input.openMoveRequest &&
    !moveUnresolved
  );
}

/**
 * The message a failed move hands back: it goes back into the composer with the pick set again,
 * so sending retries. Each device takes it back once.
 */
export function returnedMoveMessage(handoff: OrchestrationV2ThreadHandoff | null | undefined) {
  if (handoff?.state !== "failed" || handoff.message === undefined) return null;
  return {
    handoffId: handoff.handoffId,
    message: handoff.message,
    pick: {
      environmentId: handoff.environmentId,
      label: handoff.label,
      ...(handoff.projectId === undefined ? {} : { projectId: handoff.projectId }),
    } satisfies HeldMachinePick,
  };
}

/** Both machines' links as read at send: one there from the thread's machine, and one back. */
export interface LinksAtSend {
  readonly linkedThere: boolean;
  readonly linkBack: { readonly access: string } | null;
}

/**
 * Links the thread's machine and a pick that links on send both ways, with full access, before
 * the message moves the thread; resolves to why it could not, or null. It decides on both
 * machines' links as read now, never on a list kept from earlier, and a link it made there goes
 * again when the one back fails, so a failed send leaves nothing behind.
 */
export async function linkBothWays(input: {
  /** Reads both machines' links now; why not, when either cannot be read. */
  readonly readLinks: () => Promise<LinksAtSend | string>;
  readonly restrictedBack: string;
  readonly linkThere: () => Promise<string | null>;
  readonly linkBackNow: () => Promise<string | null>;
  /** Removes the link made there; false when it could not. */
  readonly unlinkThere: () => Promise<boolean>;
  /** What to say when the link back failed and the one made there could not be removed. */
  readonly leftThere: (linkBackFailure: string) => string;
}): Promise<string | null> {
  const links = await input.readLinks();
  if (typeof links === "string") return links;
  // A link back with less than full access is its owner's to raise, never this send's.
  if (links.linkBack !== null && links.linkBack.access !== "full-access") {
    return input.restrictedBack;
  }
  // Only a link this send made is this send's to undo.
  const madeThere = !links.linkedThere;
  if (madeThere) {
    const there = await input.linkThere();
    if (there !== null) return there;
  }
  if (links.linkBack !== null) return null;
  const back = await input.linkBackNow();
  if (back === null || !madeThere) return back;
  return (await input.unlinkThere().catch(() => false)) ? back : input.leftThere(back);
}
