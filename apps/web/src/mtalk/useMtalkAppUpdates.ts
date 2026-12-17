import { useAtomValue } from "@effect/atom-react";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { AuthAccessWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { useEffect } from "react";

import { getProviderUpdateRunOutcome } from "~/components/ProviderUpdateLaunchNotification.logic";
import type { useProviderUpdates } from "~/components/ProviderUpdatesAction";
import {
  closeFinishedUpdateRun,
  type UpdateRunMachine,
} from "~/components/sidebar/updateEverything.logic";
import {
  setUpdateEverythingRun,
  settleUpdateRunMachine,
} from "~/components/sidebar/updateEverythingRun";
import type { MessageResolver } from "~/i18n/messages";
import { useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentSessionStatesAtom, sessionHasScope } from "~/state/session";
import {
  applyAndWaitForMtalkUpdate,
  runMtalkAppUpdates,
  collectMtalkAppUpdates,
  type AppUpdateFailure,
  type MtalkAppUpdateTarget,
} from "./appUpdate.logic";
import {
  mtalkAppChecksAtom,
  mtalkAppUpdatePoller,
  mtalkAppUpdateDependencies,
  showMtalkAppUpdateResult,
} from "./appUpdateRuntime";

export function useMtalkAppUpdates(enabled: boolean, lookUpNewest: boolean) {
  const { environments } = useEnvironments();
  const localId = useAtomValue(localEnvironmentIdAtom);
  const checks = useAtomValue(mtalkAppChecksAtom);
  const resolve = useMessages();
  const sessionStates = useAtomValue(
    environmentSessionStatesAtom(environmentIdsKey(environments.map((env) => env.environmentId))),
  );
  const checkIds = environments
    .filter(
      (env) =>
        env.connection.phase === "connected" &&
        env.serverConfig?.environment.platform.os === "darwin",
    )
    .map((env) => env.environmentId);
  const connectedKey = environmentIdsKey(checkIds);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns one reference to the page-wide RPC polling timer for this mounted consumer
  useEffect(() => (enabled ? mtalkAppUpdatePoller.retain() : undefined), [enabled]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the shared RPC poller's connected-Mac set, without cancelling checks already in flight
  useEffect(() => {
    if (enabled)
      mtalkAppUpdatePoller.setConnected(
        connectedKey === "" ? [] : (connectedKey.split("\n") as typeof checkIds),
      );
  }, [enabled, connectedKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the confirm dialog requests one fresh check on each opening
  useEffect(() => {
    if (enabled && lookUpNewest) void mtalkAppUpdatePoller.refresh();
  }, [enabled, lookUpNewest]);

  const plan = collectMtalkAppUpdates(
    environments.flatMap((env, index) =>
      env.serverConfig?.environment.platform.os === "darwin"
        ? [
            {
              environmentId: env.environmentId,
              label: env.label,
              connected: env.connection.phase === "connected",
              permission: sessionHasScope(sessionStates[index]!, AuthAccessWriteScope)
                ? ("allowed" as const)
                : sessionDeniesScope(sessionStates[index]!, AuthAccessWriteScope)
                  ? ("denied" as const)
                  : ("pending" as const),
              local: env.environmentId === localId,
              check: checks.get(env.environmentId) ?? null,
            },
          ]
        : [],
    ),
    resolve,
  );
  return { ...plan, run: runMtalkUpdateEverything.bind(null, plan.targets, resolve) };
}

export async function runMtalkUpdateEverything(
  targets: ReadonlyArray<MtalkAppUpdateTarget>,
  m: MessageResolver,
  providers: ReturnType<typeof useProviderUpdates>,
) {
  const startedAt = mtalkAppUpdateDependencies.clock.now();
  const machines = new Map<EnvironmentId, UpdateRunMachine>();
  for (const machine of [...providers.machines, ...targets]) {
    machines.set(machine.environmentId, {
      environmentId: machine.environmentId,
      label: machine.label,
      updatesProviders: providers.machines.some(
        (provider) => provider.environmentId === machine.environmentId,
      ),
      ...("tag" in machine ? { appTag: machine.tag } : {}),
      server: null,
      handedOffVersion: null,
      startedAt,
      result: null,
      failure: null,
      providerFailure: null,
    });
  }
  setUpdateEverythingRun(() => ({
    localVersion: null,
    phase: "providers",
    restartAt: null,
    machines: [...machines.values()],
  }));
  const landed: MtalkAppUpdateTarget[] = [];
  try {
    const failures = await runMtalkAppUpdates({
      targets,
      resolve: m,
      applyAndWait: (target, onStarted) =>
        applyAndWaitForMtalkUpdate(
          // The Update Everything dialog already displayed per-machine running turns and required confirmation.
          { ...target, force: true },
          mtalkAppUpdateDependencies,
          { onStarted, resolve: m },
        ),
      updateProviders: async () =>
        (await providers.updateAll({ quiet: true })).flatMap((run): AppUpdateFailure[] => {
          const outcome = getProviderUpdateRunOutcome(run);
          return outcome.status === "updated"
            ? []
            : [
                {
                  environmentId: run.environmentId,
                  label: machines.get(run.environmentId)?.label ?? run.environmentId,
                  message:
                    outcome.status === "failed"
                      ? outcome.line
                      : m(msg("Provider update interrupted")),
                },
              ];
        }),
      startApps: (failures) => {
        for (const machine of machines.values()) {
          if (!machine.appTag)
            settleUpdateRunMachine(
              machine.environmentId,
              failures
                .filter((failure) => failure.environmentId === machine.environmentId)
                .map((failure) => failure.message)
                .join("\n") || null,
            );
        }
        setUpdateEverythingRun((run) => run && { ...run, phase: "servers" });
      },
      startApp: (target, started) =>
        setUpdateEverythingRun(
          (run) =>
            run && {
              ...run,
              machines: run.machines.map((machine) =>
                machine.environmentId === target.environmentId
                  ? {
                      ...machine,
                      appStage: started ? "restarting" : "downloading",
                      startedAt: started
                        ? machine.startedAt
                        : mtalkAppUpdateDependencies.clock.now(),
                    }
                  : machine,
              ),
            },
        ),
      settleApp: (target, failures, outcome) => {
        if (!outcome.failure) landed.push(target);
        settleUpdateRunMachine(
          target.environmentId,
          failures
            .filter((failure) => failure.environmentId === target.environmentId)
            .map((failure) => failure.message)
            .join("\n") || null,
        );
      },
    });
    setUpdateEverythingRun((run) => run && closeFinishedUpdateRun(run));
    showMtalkAppUpdateResult(failures, landed, m);
  } catch (error) {
    setUpdateEverythingRun(() => null);
    throw error;
  }
}
