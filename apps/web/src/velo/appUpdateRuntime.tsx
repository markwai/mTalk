import { useAtomValue } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { nudgeReconnectDuringUpdateRestart } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts";
import { getMessages, mSource, msg } from "gt-react";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { readUpdateEverythingRun } from "~/components/sidebar/updateEverythingRun";
import { toastManager, stackedThreadToast } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import type { MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  createVeloAppUpdatePoller,
  applyAndWaitForVeloUpdate,
  appUpdateClock,
  getVeloAppUpdateToast,
  type AppUpdateDependencies,
  type AppUpdateFailure,
} from "./appUpdate.logic";
import { veloRemoteEnvironment } from "./remoteState";
import type { VeloAppCheck, VeloAppUpdateTarget } from "./appUpdate.logic";

export const veloAppChecksAtom = Atom.make<ReadonlyMap<EnvironmentId, VeloAppCheck>>(
  new Map(),
).pipe(Atom.keepAlive);

export async function checkVeloAppUpdate(
  environmentId: EnvironmentId,
  signal?: AbortSignal,
): Promise<VeloAppCheck> {
  const result = await runAtomCommand(
    appAtomRegistry,
    veloRemoteEnvironment.updateCheck,
    { environmentId, input: {} },
    { reportFailure: false, ...(signal ? { signal } : {}) },
  );
  const check: VeloAppCheck =
    result._tag === "Success" ? { status: "success", value: result.value } : { status: "failed" };
  if (!signal?.aborted)
    appAtomRegistry.update(veloAppChecksAtom, (checks) =>
      new Map(checks).set(environmentId, check),
    );
  return check;
}

export const veloAppUpdatePoller = createVeloAppUpdatePoller({
  clock: appUpdateClock,
  check: checkVeloAppUpdate,
  publish: () => {},
});

export const veloAppUpdateDependencies: AppUpdateDependencies = {
  clock: appUpdateClock,
  check: checkVeloAppUpdate,
  apply: async (target, signal) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      veloRemoteEnvironment.updateApply,
      {
        environmentId: target.environmentId,
        input: { tag: target.tag, ...(target.force ? { force: true } : {}) },
      },
      { reportFailure: false, signal },
    );
    if (result._tag === "Success") return result.value;
    const m = await getMessages();
    if (isAtomCommandOutcomeUnknown(result))
      return {
        started: false,
        message: m(
          msg`Contact was lost while ${{ machine: target.label }} was updating. It may still finish; check that Mac.`,
        ),
      };
    const error = squashAtomCommandFailure(result);
    throw new Error(thrownErrorMessage(error, m) ?? String(error));
  },
  subscribe: (id, listener) =>
    appAtomRegistry.subscribe(
      environmentCatalog.stateAtom(id),
      (state) => listener(AsyncResult.getOrElse(state, () => null)?.phase === "connected"),
      { immediate: true },
    ),
  nudgeReconnect: (id) =>
    Effect.runCallback(
      nudgeReconnectDuringUpdateRestart({
        stateChanges: AtomRegistry.toStream(appAtomRegistry, environmentCatalog.stateAtom(id)).pipe(
          Stream.map((state) => AsyncResult.getOrElse(state, () => AVAILABLE_CONNECTION_STATE)),
        ),
        retryNow: environmentCatalog.retryNow.run(appAtomRegistry, id).pipe(Effect.ignoreCause),
      }),
    ),
};

export function showVeloAppUpdateResult(
  failures: ReadonlyArray<AppUpdateFailure>,
  landed?:
    | { readonly label: string; readonly tag: string }
    | ReadonlyArray<{ readonly label: string; readonly tag: string }>,
  m: MessageResolver = mSource,
) {
  const view = getVeloAppUpdateToast(failures, landed, m);
  toastManager.add(
    stackedThreadToast({
      type: view.type,
      title: view.title,
      ...(view.description
        ? { description: <span className="whitespace-pre-line">{view.description}</span> }
        : {}),
    }),
  );
}

export function showVeloAppUpdateBusy(m: MessageResolver = mSource) {
  toastManager.add({ type: "error", title: m(msg("An update is already running in this window")) });
}

const settingsUpdateInFlightAtom = Atom.make(false).pipe(Atom.keepAlive);

export function useVeloAppUpdateBusy() {
  return useAtomValue(settingsUpdateInFlightAtom);
}

export function isVeloAppUpdateBusy() {
  return (
    appAtomRegistry.get(settingsUpdateInFlightAtom) ||
    (readUpdateEverythingRun()?.machines.some((machine) => machine.result === null) ?? false)
  );
}

export async function updateVeloAppFromSettings(target: VeloAppUpdateTarget) {
  if (isVeloAppUpdateBusy()) {
    showVeloAppUpdateBusy(await getMessages());
    return null;
  }
  appAtomRegistry.set(settingsUpdateInFlightAtom, true);
  try {
    const m = await getMessages();
    const outcome = await applyAndWaitForVeloUpdate(target, veloAppUpdateDependencies, {
      resolve: m,
    });
    showVeloAppUpdateResult(
      outcome.failure
        ? [{ environmentId: target.environmentId, label: target.label, message: outcome.failure }]
        : [],
      outcome.failure ? undefined : target,
      m,
    );
    return outcome;
  } finally {
    appAtomRegistry.set(settingsUpdateInFlightAtom, false);
  }
}
