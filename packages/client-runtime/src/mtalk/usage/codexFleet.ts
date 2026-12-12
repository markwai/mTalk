import {
  type CodexFleetIdentity,
  isCodexFleetIdentity,
  codexIdentity,
  codexAccountKey,
  UsageLimitSourceId,
  type EnvironmentId,
  type CodexFleetAccount,
  type CodexFleetAccountsSaveInput,
  type CodexFleetAccountsSnapshot,
  type CodexFleetTarget,
  type HubAccount,
  type HubAccountsSnapshot,
} from "@t3tools/contracts";
import { codexSignInRef } from "@t3tools/shared/mtalk/usage/sources";
import { Atom } from "effect/reactivity";
import { msg, type M } from "gt-i18n";
import { minuteTick } from "../../clock.ts";
import type { EnvironmentPresentation } from "../../connection/presentation.ts";
import type { createUsageSourceAtoms } from "./atoms.ts";

type Machines = ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
type Machine = CodexFleetAccountsSnapshot["machines"][number];

export function codexHubs(machine: Machine, env: EnvironmentPresentation | undefined) {
  const config = env?.serverConfig;
  if (env?.connection.phase !== "connected" || !config?.mtalkHubAccounts) return [];
  return Object.entries(config.settings.usageLimitSources).flatMap(([id, source]) => {
    if (!source.enabled || source.kind !== "cliproxy") return [];
    const sourceId = UsageLimitSourceId.make(id);
    const host = URL.parse(source.url)?.host;
    return [
      {
        environmentId: machine.environmentId,
        sourceId,
        hub: source.label?.trim() || host || id,
        label: [machine.label, source.label?.trim() || host, id].filter(Boolean).join(" · "),
        url: source.url,
      },
    ];
  });
}

type Hub = ReturnType<typeof codexHubs>[number];
type LoadedHub = Hub & { readonly snapshot: HubAccountsSnapshot | null; readonly manage: boolean };

export function codexPresence(
  identity: CodexFleetIdentity,
  snapshot: HubAccountsSnapshot,
  ambiguousEmail: boolean,
) {
  const matches = snapshot.accounts.filter(
    (entry) =>
      entry.provider === "codex" && codexIdentity(entry).email === codexIdentity(identity).email,
  );
  const exact = matches.filter((entry) => codexAccountKey(entry) === codexAccountKey(identity));
  const candidates = exact.length
    ? exact
    : matches.filter((entry) => !identity.workspaceId || !entry.workspaceId);
  if (candidates.length) {
    if ((!identity.workspaceId || !exact.length) && (matches.length > 1 || ambiguousEmail))
      return "unknown";
    if (candidates.some((entry) => !entry.disabled && !entry.error)) return "present";
    return candidates.every((entry) => entry.disabled) ? "off" : "unavailable";
  }
  const pending = snapshot.pending.find((entry) => entry.provider === "codex");
  if (pending)
    return !pending.targetId && pending.fleetRef === codexSignInRef(identity, snapshot.hubRevision)
      ? "pending"
      : "busy";
  if (snapshot.waitingElsewhere.some((entry) => entry.provider === "codex")) return "busy";
  return "missing";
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
  const hubAccounts = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((sourceId: UsageLimitSourceId) => {
      const sourceUrl = Atom.make((read) => {
        const env = read(presentations).get(environmentId);
        const source = env?.serverConfig?.settings.usageLimitSources[sourceId];
        return env?.connection.phase === "connected" && source?.enabled ? source.url : undefined;
      });
      return Atom.make((get) => {
        get(sourceUrl);
        get(refreshHubs);
        get(commands.hubChanges(environmentId));
        return commands.accounts.run(get.registry, { environmentId, input: { sourceId } });
      });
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
          const read = needed ? get(hubAccounts(choice.environmentId)(choice.sourceId)) : null;
          return {
            ...choice,
            manage,
            snapshot: read?._tag === "Success" && !read.waiting ? read.value : null,
            loading: !!read && (read.waiting || read._tag === "Initial"),
          };
        });
        const origin = hubs.filter((hub) => hub.environmentId === environmentId);
        const available = origin.flatMap((hub) =>
          (hub.snapshot?.accounts ?? [])
            .filter(
              (account) =>
                account.provider === "codex" &&
                account.configurable &&
                !account.error &&
                isCodexFleetIdentity(codexIdentity(account)) &&
                !accounts.some((row) => codexAccountKey(row) === codexAccountKey(account)),
            )
            .map((account) => ({ hub, account })),
        );
        const rows = accounts.map((account) => {
          const ambiguousEmail = accounts.some(
            (other) =>
              other !== account && codexIdentity(other).email === codexIdentity(account).email,
          );
          return {
            account,
            ambiguousEmail,
            targets: account.targets.map((target) => {
              const { state, hub } = targetStatus(
                target,
                account,
                machines.some((item) => item.environmentId === target.environmentId)
                  ? envs.get(target.environmentId)
                  : undefined,
                hubs,
                ambiguousEmail,
              );
              const name =
                machines.find((machine) => machine.environmentId === target.environmentId)?.label ??
                target.environmentId;
              return {
                name,
                target,
                state,
                hub,
                actionable: hub?.manage && (state === "pending" || state === "missing"),
              };
            }),
          };
        });
        const options = machines.flatMap((machine) => {
          const sources = choices.filter((hub) => hub.environmentId === machine.environmentId);
          return sources.length
            ? sources.map(({ environmentId, sourceId, label, hub }) => ({
                target: { environmentId, sourceId } as CodexFleetTarget,
                label:
                  sources.filter((item) => item.hub === hub).length > 1
                    ? label
                    : machine.label + " · " + hub,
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
          rows,
          options,
          destination,
          canSave: !!destination && get(commands.codexFleetSave.permissionAtom(environmentId)),
          failed: result._tag === "Failure",
          loading: result.waiting || result._tag === "Initial",
        };
      },
      (refresh) => {
        refresh(refreshHubs);
      },
    ),
  );
}

export type CodexFleetView = Atom.Type<ReturnType<ReturnType<typeof createCodexFleetAtoms>>>;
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

export function targetChoices(view: CodexFleetView, edit: CodexEdit) {
  const options = [...view.options];
  for (const target of edit.targets) {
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
        label: [target.environmentId, target.sourceId].filter(Boolean).join(" · "),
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
  readonly identity: CodexFleetIdentity;
  readonly revision: string;
  readonly ambiguousEmail: boolean;
}

export function signInState(intent: CodexSignInIntent, snapshot: HubAccountsSnapshot) {
  if (snapshot.hubRevision !== intent.revision) return "changed";
  return codexPresence(intent.identity, snapshot, intent.ambiguousEmail);
}

export function codexSignInPrompt(intent: CodexSignInIntent, snapshot: HubAccountsSnapshot, m: M) {
  const state = signInState(intent, snapshot);
  if (state === "changed") return m(msg("Hub changed. Refresh and try again."));
  if (state === "present" || state === "off") return m(msg("Account found"));
  if (state !== "missing") return codexStatusLabel(state, m);
  return m(msg("Sign in"));
}
