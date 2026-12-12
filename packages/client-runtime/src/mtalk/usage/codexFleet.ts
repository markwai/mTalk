import {
  type CodexFleetIdentity,
  isCodexFleetIdentity,
  codexIdentity,
  codexAccountKey,
  codexIdentitiesOverlap,
  type EnvironmentId,
  type CodexFleetAccount,
  type CodexFleetAccountsSaveInput,
  type CodexFleetAccountsSnapshot,
  type CodexFleetTarget,
  type HubAccount,
  type HubAccountsSnapshot,
  type HubSignIn,
} from "@t3tools/contracts";
import { codexSignInRef } from "@t3tools/shared/mtalk/usage/sources";
import { Atom } from "effect/reactivity";
import { msg, type M } from "gt-i18n";
import { minuteTick } from "../../clock.ts";
import type { EnvironmentPresentation } from "../../connection/presentation.ts";
import type { createUsageSourceAtoms } from "./atoms.ts";
import { configuredHubSources } from "./hubAccounts.ts";

type Machines = ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
type Machine = CodexFleetAccountsSnapshot["machines"][number];

export function codexHubs(machine: Machine, env: EnvironmentPresentation | undefined) {
  const config = env?.serverConfig;
  if (
    env?.connection.phase !== "connected" ||
    !config?.mtalkHubAccounts ||
    !config.mtalkCodexFleetAccounts
  )
    return [];
  return configuredHubSources(config.settings.usageLimitSources).map(({ id, label, url }) => ({
    environmentId: machine.environmentId,
    sourceId: id,
    hub: label,
    label: machine.label + " · " + label,
    url,
  }));
}

type Hub = ReturnType<typeof codexHubs>[number];
type LoadedHub = Hub & {
  readonly snapshot: HubAccountsSnapshot | null;
  readonly manage: boolean;
  readonly loading?: boolean;
};

function matchesSignIn(
  session: HubSignIn,
  identity: CodexFleetIdentity,
  snapshot: HubAccountsSnapshot,
) {
  return (
    session.provider === "codex" &&
    session.sourceId === snapshot.sourceId &&
    session.targetId === undefined &&
    session.fleetRef === codexSignInRef(identity, snapshot.hubRevision)
  );
}

export function codexPresence(
  identity: CodexFleetIdentity,
  snapshot: HubAccountsSnapshot,
  ambiguousEmail: boolean,
  knownWorkspaceId?: string,
) {
  const matches = snapshot.accounts.filter(
    (entry) =>
      entry.provider === "codex" && codexIdentity(entry).email === codexIdentity(identity).email,
  );
  const exact = matches.filter((entry) => codexAccountKey(entry) === codexAccountKey(identity));
  const candidates = exact.length
    ? exact
    : matches.filter((entry) => codexIdentitiesOverlap(identity, entry));
  // An OAuth response can include a new workspace before the fleet's hub read catches up.
  const workspace = knownWorkspaceId && { email: identity.email, workspaceId: knownWorkspaceId };
  const uncertain =
    (!identity.workspaceId || !exact.length) &&
    (matches.length > 1 ||
      ambiguousEmail ||
      (workspace && matches.some((entry) => !codexIdentitiesOverlap(workspace, entry))));
  if (candidates.length && !uncertain) {
    if (candidates.some((entry) => !entry.disabled && !entry.error)) return "present";
    return candidates.every((entry) => entry.disabled) ? "off" : "unavailable";
  }
  const pending = snapshot.pending.find((entry) => entry.provider === "codex");
  if (pending) return matchesSignIn(pending, identity, snapshot) ? "pending" : "busy";
  if (snapshot.waitingElsewhere.some((entry) => entry.provider === "codex")) return "busy";
  return candidates.length ? "unknown" : "missing";
}

export function targetStatus(
  target: CodexFleetTarget,
  account: CodexFleetAccount,
  env: EnvironmentPresentation | undefined,
  hubs: readonly LoadedHub[],
  ambiguousEmail: boolean,
) {
  if (env?.connection.phase === "unsupported") return { state: "unsupported" } as const;
  if (env?.connection.phase !== "connected") return { state: "offline" } as const;
  if (!env.serverConfig) return { state: "unavailable" } as const;
  if (!env.serverConfig.mtalkHubAccounts || !env.serverConfig.mtalkCodexFleetAccounts)
    return { state: "unsupported" } as const;
  const choices = hubs.filter(
    (hub) =>
      hub.environmentId === target.environmentId &&
      (!target.sourceId || hub.sourceId === target.sourceId),
  );
  const hub = choices[0];
  if (!hub) return { state: "unconfigured" } as const;
  if (choices.length > 1) return { state: "choose" } as const;
  if (hub.loading) return { state: "loading", hub } as const;
  if (!hub.snapshot) return { state: "unavailable", hub } as const;
  return { state: codexPresence(account, hub.snapshot, ambiguousEmail), hub } as const;
}

export function codexStatusLabel(state: ReturnType<typeof targetStatus>["state"], m: M) {
  switch (state) {
    case "present":
      return m(msg("On"));
    case "off":
      return m(msg("Off"));
    case "unknown":
      return m(msg("Check workspace"));
    case "loading":
      return m(msg("Loading…"));
    case "unavailable":
      return m(msg("Unavailable"));
    case "unsupported":
      return m(msg("Update mTalk"));
    case "offline":
      return m(msg("Offline"));
    case "unconfigured":
      return m(msg("Set up hub"));
    case "choose":
      return m(msg("Choose hub"));
    case "pending":
      return m(msg("Sign-in pending"));
    case "busy":
      return m(msg("Another sign-in pending"));
    case "missing":
      return m(msg("Missing"));
  }
}

export const refreshHubs = Atom.make((get) => {
  get.addFinalizer(minuteTick.subscribe(() => get.setSelf({})));
  return {};
});

export function availableCodexAccounts(
  origin: readonly LoadedHub[],
  accounts: readonly CodexFleetAccount[],
) {
  return origin.flatMap((hub) =>
    (hub.snapshot?.accounts ?? [])
      .filter(
        (account) =>
          account.provider === "codex" &&
          account.configurable &&
          !account.error &&
          isCodexFleetIdentity(codexIdentity(account)) &&
          !accounts.some((row) => codexIdentitiesOverlap(row, account)),
      )
      .map((account) => ({ hub, account })),
  );
}

export function createCodexFleetAtoms<R, E>(
  commands: ReturnType<typeof createUsageSourceAtoms<R, E>>,
  presentations: Atom.Atom<Machines>,
) {
  const roster = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      get(refreshHubs);
      return commands.codexFleetGet.run(get.registry, { environmentId, input: undefined });
    }),
  );
  const hubAccounts = Atom.family(
    ({ environmentId, sourceId }: Pick<Hub, "environmentId" | "sourceId" | "url">) =>
      Atom.make((get) => {
        get(refreshHubs);
        get(commands.hubChanges(environmentId));
        return commands.accounts.run(get.registry, { environmentId, input: { sourceId } });
      }),
  );
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.readable(
      (get) => {
        const envs = get(presentations);
        const local = envs.get(environmentId);
        const result = get(roster(environmentId));
        const snapshot = result._tag === "Success" ? result.value : null;
        const members = [...(snapshot?.machines ?? [])];
        if (!members.some((machine) => machine.environmentId === environmentId))
          members.unshift({ environmentId, label: local?.entry.target.label ?? environmentId });
        const machines = members.map(({ environmentId, label }) => ({
          environmentId,
          label: members.some(
            (other) => other.environmentId !== environmentId && other.label === label,
          )
            ? [label, environmentId.slice(0, 8)].join(" · ")
            : label,
        }));
        const accounts = snapshot?.accounts ?? [];
        const choices = machines.flatMap((machine) =>
          codexHubs(machine, envs.get(machine.environmentId)),
        );
        const hubs = choices.map((choice) => {
          const manage = get(commands.accountCommand.permissionAtom(choice.environmentId));
          const needed =
            (environmentId === choice.environmentId ||
              accounts.some((row) =>
                row.targets.some(
                  (target) =>
                    target.environmentId === choice.environmentId &&
                    (!target.sourceId || target.sourceId === choice.sourceId),
                ),
              )) &&
            get(commands.codexFleetGet.permissionAtom(choice.environmentId));
          const read = needed
            ? get(
                hubAccounts({
                  environmentId: choice.environmentId,
                  sourceId: choice.sourceId,
                  url: choice.url,
                }),
              )
            : null;
          return {
            ...choice,
            manage,
            snapshot: read?._tag === "Success" ? read.value : null,
            loading: read?._tag === "Initial",
          };
        });
        const origin = hubs.filter((hub) => hub.environmentId === environmentId);
        const available = availableCodexAccounts(origin, accounts);
        const options = machines.flatMap((machine) => {
          const sources = choices.filter((hub) => hub.environmentId === machine.environmentId);
          return sources.length
            ? sources.map(({ environmentId, sourceId, label }) => ({
                target: { environmentId, sourceId } as CodexFleetTarget,
                label,
              }))
            : [
                {
                  target: { environmentId: machine.environmentId } as CodexFleetTarget,
                  label: machine.label,
                },
              ];
        });
        const destination = snapshot?.destination;
        return {
          origin,
          available,
          environmentId,
          accounts,
          envs,
          hubs,
          machines,
          options,
          destination,
          canSave: !!destination && get(commands.codexFleetSave.permissionAtom(environmentId)),
          failed: result._tag === "Failure",
          loading: result._tag === "Initial",
        };
      },
      (refresh) => {
        refresh(refreshHubs);
      },
    ),
  );
}

export type CodexFleetView = Atom.Type<ReturnType<ReturnType<typeof createCodexFleetAtoms>>>;

export function codexFleetRows(view: CodexFleetView, otherOrigins: readonly LoadedHub[] = []) {
  const { accounts, hubs, machines, envs } = view;
  const workspaces = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const account of accounts) {
    const { email, workspaceId } = codexIdentity(account);
    if (workspaces.has(email)) ambiguous.add(email);
    workspaces.set(email, workspaceId ?? "");
  }
  for (const hub of [...hubs, ...otherOrigins]) {
    for (const account of hub.snapshot?.accounts ?? []) {
      if (account.provider !== "codex") continue;
      const { email, workspaceId } = codexIdentity(account);
      if (!workspaceId) continue;
      const known = workspaces.get(email);
      if (known && known !== workspaceId) ambiguous.add(email);
      workspaces.set(email, workspaceId);
    }
  }
  return accounts.map((account) => {
    const identity = codexIdentity(account);
    const ambiguousEmail = ambiguous.has(identity.email);
    return {
      account,
      ambiguousEmail,
      knownWorkspaceId: workspaces.get(identity.email),
      targets: account.targets.map((target) => {
        const machine = machines.find((item) => item.environmentId === target.environmentId);
        const { state, hub } = targetStatus(
          target,
          account,
          machine ? envs.get(target.environmentId) : undefined,
          hubs,
          ambiguousEmail,
        );
        const name = machine?.label ?? target.environmentId;
        const intent =
          hub?.manage &&
          hub.snapshot &&
          (state === "pending" || state === "missing" || state === "unknown")
            ? {
                name,
                hub: hub.hub,
                identity,
                destination: view.destination,
                revision: hub.snapshot.hubRevision,
              }
            : undefined;
        return { name, target, state, hub, intent };
      }),
    };
  });
}

export type CodexFleetPanel = { view: CodexFleetView; rows: ReturnType<typeof codexFleetRows> };

export function codexFleetPanels(
  views: readonly CodexFleetView[],
): Map<EnvironmentId, CodexFleetPanel> {
  return new Map(
    views.map((view) => {
      const peers = views.filter(
        (other) => view.destination && view.destination === other.destination,
      );
      const owner = peers.find((item) => item.canSave) ?? peers[0];
      const rows =
        owner === view
          ? codexFleetRows(
              view,
              peers.filter((item) => item !== view).flatMap((item) => item.origin),
            )
          : [];
      return [view.environmentId, { view, rows }] as const;
    }),
  );
}

export type CodexEdit = {
  readonly destination: string;
  readonly change:
    | Omit<Extract<CodexFleetAccountsSaveInput, { action: "enroll" }>, "targets" | "destination">
    | { readonly action: "update"; readonly previous: CodexFleetAccount };
  readonly targets: readonly CodexFleetTarget[];
  readonly identity: CodexFleetIdentity;
};

export function enrollment(destination: string, hub: LoadedHub, account: HubAccount): CodexEdit {
  return {
    destination,
    identity: codexIdentity(account),
    change: {
      action: "enroll",
      sourceId: hub.sourceId,
      hubRevision: hub.snapshot!.hubRevision,
      accountId: account.id,
      revision: account.revision,
    },
    targets: [{ environmentId: hub.environmentId, sourceId: hub.sourceId }],
  };
}

export function editTargets(destination: string, previous: CodexFleetAccount): CodexEdit {
  return {
    destination,
    identity: previous,
    change: { action: "update", previous },
    targets: previous.targets,
  };
}

export function targetChoices(view: Pick<CodexFleetView, "options" | "machines">, edit: CodexEdit) {
  const previous = edit.change.action === "update" ? edit.change.previous.targets : [];
  const options = view.options.map((option) => {
    if (option.target.sourceId) return option;
    const saved = previous.find((item) => item.environmentId === option.target.environmentId);
    return saved?.sourceId
      ? { target: saved, label: [option.label, saved.sourceId].join(" · ") }
      : option;
  });
  for (const target of [...edit.targets, ...previous]) {
    const choices = options.filter(
      (option) => option.target.environmentId === target.environmentId,
    );
    if (
      !choices.some(
        (option) =>
          !option.target.sourceId ||
          option.target.sourceId === target.sourceId ||
          (!target.sourceId && choices.length === 1),
      )
    ) {
      options.push({
        target,
        label: [
          view.machines.find((machine) => machine.environmentId === target.environmentId)?.label ??
            target.environmentId,
          target.sourceId,
        ]
          .filter(Boolean)
          .join(" · "),
      });
    }
  }
  return options.map(({ target, label }) => {
    const existing = edit.targets.find((item) => item.environmentId === target.environmentId);
    const checked =
      !!existing &&
      (existing.sourceId === target.sourceId ||
        (!target.sourceId &&
          options.filter((item) => item.target.environmentId === target.environmentId).length ===
            1) ||
        (!existing.sourceId &&
          options.filter((item) => item.target.environmentId === target.environmentId).length ===
            1));
    const others = edit.targets.filter((item) => item.environmentId !== target.environmentId);
    return {
      label,
      checked,
      target,
      next: { ...edit, targets: checked ? others : [...others, target] },
    };
  });
}

export interface CodexSignInIntent {
  readonly name: string;
  readonly hub: string;
  readonly identity: CodexFleetIdentity;
  readonly revision: string;
  readonly destination: CodexFleetView["destination"];
}

export function codexSignInView(
  intent: CodexSignInIntent,
  snapshot: HubAccountsSnapshot,
  rows: CodexFleetPanel["rows"] | undefined,
) {
  const key = codexAccountKey(intent.identity);
  const row = rows?.find(({ account }) => codexAccountKey(account) === key);
  const state =
    snapshot.hubRevision !== intent.revision
      ? "changed"
      : codexPresence(
          intent.identity,
          snapshot,
          row?.ambiguousEmail ?? true,
          row?.knownWorkspaceId,
        );
  return {
    state,
    canStart: state === "missing" || state === "unknown",
    snapshot: {
      ...snapshot,
      label: intent.hub,
      pending:
        state === "changed"
          ? []
          : snapshot.pending.filter((entry) => matchesSignIn(entry, intent.identity, snapshot)),
      waitingElsewhere: [],
      accounts: state === "changed" ? [] : snapshot.accounts,
    },
  } as const;
}

export function codexSignInPrompt(state: ReturnType<typeof codexSignInView>["state"], m: M) {
  if (state === "changed")
    return m(msg("Hub changed. Close this view and refresh the account list."));
  if (state === "missing") return m(msg("The requested account is still missing."));
  if (state === "present" || state === "off") return m(msg("Account found"));
  return codexStatusLabel(state, m);
}
