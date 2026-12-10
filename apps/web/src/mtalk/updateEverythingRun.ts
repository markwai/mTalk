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
import { m } from "~/i18n/messages";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";

import {
  applyAndWaitForMtalkUpdate,
  runMtalkAppUpdates,
  type AppUpdateFailure,
} from "./appUpdateRunner";
import {
  mtalkAppUpdateDependencies,
  mtalkAppUpdateStorage,
  showMtalkAppUpdateResult,
} from "./appUpdateRuntime";
import type { MtalkAppUpdateTarget } from "./updateEverything.logic";

export async function runMtalkUpdateEverything(
  targets: ReadonlyArray<MtalkAppUpdateTarget>,
  providers: ReturnType<typeof useProviderUpdates>,
) {
  const startedAt = Date.now();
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
  const storage = mtalkAppUpdateStorage();
  try {
    const failures = await runMtalkAppUpdates({
      targets,
      now: Date.now,
      save: storage.save,
      clearSaved: storage.clear,
      applyAndWait: (target) => applyAndWaitForMtalkUpdate(target, mtalkAppUpdateDependencies),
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
      beforeLocalRestart: (failures) => {
        if (failures.length > 0) showMtalkAppUpdateResult(failures);
      },
      startApp: (target) =>
        setUpdateEverythingRun(
          (run) =>
            run && {
              ...run,
              machines: run.machines.map((machine) =>
                machine.environmentId === target.environmentId
                  ? { ...machine, appStarted: true, startedAt: Date.now() }
                  : machine,
              ),
            },
        ),
      settleApp: (target, failures) =>
        settleUpdateRunMachine(
          target.environmentId,
          failures
            .filter((failure) => failure.environmentId === target.environmentId)
            .map((failure) => failure.message)
            .join("\n") || null,
        ),
    });
    setUpdateEverythingRun((run) => run && closeFinishedUpdateRun(run));
    showMtalkAppUpdateResult(failures);
  } catch (error) {
    setUpdateEverythingRun(() => null);
    throw error;
  }
}
