import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type EnvironmentId,
  type MtalkUpdateCheckResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react";
import { useEffect, useState } from "react";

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
import { toastManager } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { mtalkRemoteEnvironment } from "./remoteState";
import {
  collectMtalkAppUpdates,
  mtalkAppUpdateLanded,
  mtalkAppUpdateTimeout,
  type MtalkAppUpdateTarget,
} from "./updateEverything.logic";

const UPDATE_INTERVAL_MS = 30 * 60 * 1000;
const LANDING_TIMEOUT_MS = 10 * 60 * 1000;

export function useMtalkAppUpdates() {
  const { environments } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const resolve = useMessages();
  const allowed = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const checkUpdate = useAtomCommand(mtalkRemoteEnvironment.updateCheck, { reportFailure: false });
  const applyUpdate = useAtomCommand(mtalkRemoteEnvironment.updateApply, { reportFailure: false });
  const [checks, setChecks] = useState<ReadonlyMap<EnvironmentId, MtalkUpdateCheckResult>>(
    new Map(),
  );
  const checkIds = environments
    .filter((env) => env.connection.phase === "connected" && allowed.has(env.environmentId))
    .map((env) => env.environmentId)
    .join("\n");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks connected hosts over RPC after load and every 30 minutes, restarting when connectivity or grants change
  useEffect(() => {
    let cancelled = false;
    const check = () => {
      for (const id of checkIds.split("\n").filter(Boolean)) {
        const environmentId = id as EnvironmentId;
        void checkUpdate({ environmentId, input: {} }).then((result) => {
          if (!cancelled && result._tag === "Success") {
            setChecks((previous) => new Map(previous).set(environmentId, result.value));
          }
        });
      }
    };
    const initial = window.setTimeout(check, 4_000);
    const interval = window.setInterval(check, UPDATE_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [checkIds, checkUpdate]);

  const plan = collectMtalkAppUpdates(
    environments
      .filter((env) => env.serverConfig?.environment.platform.os === "darwin")
      .map((env) => ({
        environmentId: env.environmentId,
        label: env.label,
        connected: env.connection.phase === "connected",
        canApply: allowed.has(env.environmentId),
        local: env.environmentId === primaryId,
        check: checks.get(env.environmentId) ?? null,
      })),
    resolve,
  );

  const applyAndWait = async (target: MtalkAppUpdateTarget): Promise<string | null> => {
    const controller = new AbortController();
    let disconnected = false;
    let reconnected = false;
    let started = false;
    let checking = false;
    let settled = false;
    let unsubscribe = () => {};
    let interval: ReturnType<typeof setInterval> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise((finish) => {
      const settle = (failure: string | null) => {
        if (settled) return;
        settled = true;
        controller.abort();
        clearTimeout(timer);
        clearInterval(interval);
        unsubscribe();
        finish(failure);
      };
      const verify = async () => {
        if (!started || !reconnected || checking || settled) return;
        checking = true;
        const result = await checkUpdate(
          { environmentId: target.environmentId, input: {} },
          { signal: controller.signal },
        );
        checking = false;
        if (settled || result._tag !== "Success") return;
        setChecks((previous) => new Map(previous).set(target.environmentId, result.value));
        if (mtalkAppUpdateLanded(target.tag, reconnected, result.value)) settle(null);
      };
      unsubscribe = appAtomRegistry.subscribe(
        environmentCatalog.stateAtom(target.environmentId),
        (state) => {
          const connection = AsyncResult.getOrElse(state, () => null);
          if (connection?.phase !== "connected") disconnected = true;
          else if (disconnected) {
            reconnected = true;
            void verify();
          }
        },
      );
      timer = setTimeout(() => settle(mtalkAppUpdateTimeout(target.tag)), LANDING_TIMEOUT_MS);
      interval = setInterval(() => void verify(), 3_000);
      void applyUpdate(
        { environmentId: target.environmentId, input: { tag: target.tag } },
        { signal: controller.signal },
      ).then((result) => {
        if (settled) return;
        if (result._tag === "Failure") {
          const error = squashAtomCommandFailure(result);
          settle(thrownErrorMessage(error, m) ?? String(error));
        } else if (!result.value.started) settle(result.value.message);
        else {
          started = true;
          void verify();
        }
      });
    });
  };

  return {
    ...plan,
    run: async (providers: ReturnType<typeof useProviderUpdates>) => {
      const startedAt = Date.now();
      const machines = new Map<EnvironmentId, UpdateRunMachine>();
      for (const machine of providers.machines) {
        machines.set(machine.environmentId, {
          environmentId: machine.environmentId,
          label: machine.label,
          updatesProviders: true,
          server: null,
          handedOffVersion: null,
          startedAt,
          result: null,
          failure: null,
          providerFailure: null,
        });
      }
      for (const target of plan.targets) {
        machines.set(target.environmentId, {
          environmentId: target.environmentId,
          label: target.label,
          updatesProviders: machines.has(target.environmentId),
          appTag: target.tag,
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
        machines: Array.from(machines.values()),
      }));
      const failures = new Map<EnvironmentId, string>();
      const runs = await providers.updateAll({ quiet: true });
      for (const run of runs) {
        const outcome = getProviderUpdateRunOutcome(run);
        if (outcome.status !== "updated")
          failures.set(
            run.environmentId,
            outcome.status === "failed" ? outcome.line : m(msg("Provider update interrupted")),
          );
      }
      for (const machine of machines.values()) {
        if (!machine.appTag)
          settleUpdateRunMachine(
            machine.environmentId,
            failures.get(machine.environmentId) ?? null,
          );
      }
      setUpdateEverythingRun((run) => run && { ...run, phase: "servers" });
      for (const target of plan.targets) {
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
        );
        const failure = await applyAndWait(target);
        const combined =
          [failures.get(target.environmentId), failure].filter(Boolean).join("\n") || null;
        if (combined) failures.set(target.environmentId, combined);
        settleUpdateRunMachine(target.environmentId, combined);
      }
      setUpdateEverythingRun((run) => run && closeFinishedUpdateRun(run));
      toastManager.add({
        type: failures.size > 0 ? "error" : "success",
        title: m(msg("Updates finished")),
        description: Array.from(
          failures,
          ([id, failure]) => `${machines.get(id)?.label}: ${failure}`,
        ).join("\n"),
      });
    },
  };
}
