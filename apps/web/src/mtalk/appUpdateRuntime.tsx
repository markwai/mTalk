import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { nudgeReconnectDuringUpdateRestart } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { toastManager, stackedThreadToast } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { createMtalkAppUpdatePoller } from "./appUpdatePoller";
import { createMtalkAppUpdateStorage } from "./appUpdateRecovery";
import {
  applyAndWaitForMtalkUpdate,
  appUpdateClock,
  getMtalkAppUpdateToast,
  type AppUpdateDependencies,
  type AppUpdateFailure,
} from "./appUpdateRunner";
import { acquireMtalkAppUpdate } from "./appUpdateState";
import { mtalkRemoteEnvironment } from "./remoteState";
import type { MtalkAppCheck } from "./updateEverything.logic";

export const mtalkAppChecksAtom = Atom.make<ReadonlyMap<EnvironmentId, MtalkAppCheck>>(
  new Map(),
).pipe(Atom.keepAlive);

async function check(
  environmentId: EnvironmentId,
  signal?: AbortSignal,
  publish = true,
): Promise<MtalkAppCheck> {
  const result = await runAtomCommand(
    appAtomRegistry,
    mtalkRemoteEnvironment.updateCheck,
    { environmentId, input: {} },
    { reportFailure: false, signal },
  );
  const check: MtalkAppCheck =
    result._tag === "Success" ? { status: "success", value: result.value } : { status: "failed" };
  if (publish)
    appAtomRegistry.update(mtalkAppChecksAtom, (checks) =>
      new Map(checks).set(environmentId, check),
    );
  return check;
}

export const mtalkAppUpdatePoller = createMtalkAppUpdatePoller({
  clock: appUpdateClock,
  check: (id) => check(id, undefined, false),
  publish: (id, result) =>
    appAtomRegistry.update(mtalkAppChecksAtom, (checks) => new Map(checks).set(id, result)),
});

export const mtalkAppUpdateDependencies: AppUpdateDependencies = {
  clock: appUpdateClock,
  check,
  apply: async (target, signal) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      mtalkRemoteEnvironment.updateApply,
      { environmentId: target.environmentId, input: { tag: target.tag } },
      { reportFailure: false, signal },
    );
    if (result._tag === "Success") return result.value;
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

export function mtalkAppUpdateStorage() {
  return createMtalkAppUpdateStorage(
    {
      getItem: (key) => window.localStorage.getItem(key),
      setItem: (key, value) => window.localStorage.setItem(key, value),
      removeItem: (key) => window.localStorage.removeItem(key),
    },
    appUpdateClock.now,
  );
}

export function showMtalkAppUpdateResult(
  failures: ReadonlyArray<AppUpdateFailure>,
  landed?: { readonly label: string; readonly tag: string },
) {
  const view = getMtalkAppUpdateToast(failures, landed);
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

export function startMtalkAppUpdateLaunchNotice(): void {
  const saved = mtalkAppUpdateStorage().take();
  if (!saved) return;
  const release = acquireMtalkAppUpdate("everything");
  if (!release) return;
  void applyAndWaitForMtalkUpdate(saved.target, mtalkAppUpdateDependencies, true).then(
    (outcome) => {
      release();
      showMtalkAppUpdateResult(
        outcome.failure
          ? [
              ...saved.failures,
              {
                environmentId: saved.target.environmentId,
                label: saved.target.label,
                message: outcome.failure,
              },
            ]
          : saved.failures,
        outcome.failure ? undefined : saved.target,
      );
    },
  );
}
