import { useAtomValue } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { nudgeReconnectDuringUpdateRestart } from "@t3tools/client-runtime/state/server";
import { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { readUpdateEverythingRun } from "~/components/sidebar/updateEverythingRun";
import { toastManager, stackedThreadToast } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  createMtalkAppUpdatePoller,
  type SavedMtalkAppUpdate,
  applyAndWaitForMtalkUpdate,
  appUpdateClock,
  getMtalkAppUpdateToast,
  type AppUpdateDependencies,
  type AppUpdateFailure,
} from "./appUpdate.logic";
import { mtalkRemoteEnvironment } from "./remoteState";
import type { MtalkAppCheck, MtalkAppUpdateTarget } from "./appUpdate.logic";

export const mtalkAppChecksAtom = Atom.make<ReadonlyMap<EnvironmentId, MtalkAppCheck>>(
  new Map(),
).pipe(Atom.keepAlive);

const pendingChecks = new Map<EnvironmentId, Promise<MtalkAppCheck>>();
export async function checkMtalkAppUpdate(
  environmentId: EnvironmentId,
  signal?: AbortSignal,
): Promise<MtalkAppCheck> {
  let pending = pendingChecks.get(environmentId);
  if (!pending) {
    pending = runAtomCommand(
      appAtomRegistry,
      mtalkRemoteEnvironment.updateCheck,
      { environmentId, input: {} },
      { reportFailure: false },
    )
      .then((result): MtalkAppCheck =>
        result._tag === "Success"
          ? { status: "success", value: result.value }
          : { status: "failed" },
      )
      .finally(() => pendingChecks.delete(environmentId));
    pendingChecks.set(environmentId, pending);
  }
  const result = await pending;
  if (!signal?.aborted)
    appAtomRegistry.update(mtalkAppChecksAtom, (checks) =>
      new Map(checks).set(environmentId, result),
    );
  return result;
}

export const mtalkAppUpdatePoller = createMtalkAppUpdatePoller({
  clock: appUpdateClock,
  check: checkMtalkAppUpdate,
  publish: () => {},
});

export const mtalkAppUpdateDependencies: AppUpdateDependencies = {
  clock: appUpdateClock,
  check: checkMtalkAppUpdate,
  apply: async (target, signal) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      mtalkRemoteEnvironment.updateApply,
      { environmentId: target.environmentId, input: { tag: target.tag } },
      { reportFailure: false, signal },
    );
    if (result._tag === "Success") return result.value;
    if (isAtomCommandOutcomeUnknown(result))
      return { started: false, outcomeUnknown: true, message: "" };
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
  landed?:
    | { readonly label: string; readonly tag: string }
    | ReadonlyArray<{ readonly label: string; readonly tag: string }>,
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
  const release = acquireMtalkAppUpdate("everything");
  if (!release) return;
  const storage = mtalkAppUpdateStorage();
  const saved = storage.read();
  if (!saved) {
    release();
    return;
  }
  void (async () => {
    try {
      const outcome = await applyAndWaitForMtalkUpdate(saved.target, mtalkAppUpdateDependencies, {
        resume: saved,
      });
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
      storage.clear(saved);
    } finally {
      release();
    }
  })().catch(() => {});
}

export function showMtalkAppUpdateBusy() {
  toastManager.add({ type: "error", title: m(msg("An update is already running in this window")) });
}

const appUpdateOwnerAtom = Atom.make<"settings" | "everything" | null>(null).pipe(Atom.keepAlive);

export function useMtalkAppUpdateBusy() {
  return useAtomValue(appUpdateOwnerAtom) !== null;
}

export function isMtalkAppUpdateBusy() {
  return appAtomRegistry.get(appUpdateOwnerAtom) !== null || readUpdateEverythingRun() !== null;
}

export function acquireMtalkAppUpdate(owner: "settings" | "everything"): (() => void) | null {
  if (isMtalkAppUpdateBusy()) return null;
  appAtomRegistry.set(appUpdateOwnerAtom, owner);
  return () => appAtomRegistry.set(appUpdateOwnerAtom, null);
}

export const MTALK_APP_UPDATE_RESULT_KEY = "mtalk:app-update-result:v1";
const MAX_AGE_MS = 60 * 60_000;
const SavedResult = Schema.Struct({
  savedAt: Schema.Number,
  previousTag: Schema.NullOr(Schema.String),
  target: Schema.Struct({
    environmentId: EnvironmentId,
    label: Schema.String,
    tag: Schema.String,
    local: Schema.Boolean,
    previousTag: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  failures: Schema.Array(
    Schema.Struct({ environmentId: EnvironmentId, label: Schema.String, message: Schema.String }),
  ),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(SavedResult));

export function createMtalkAppUpdateStorage(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  now: () => number,
) {
  const clear = (record?: SavedMtalkAppUpdate) => {
    try {
      if (
        record &&
        JSON.stringify(decode(storage.getItem(MTALK_APP_UPDATE_RESULT_KEY))) !==
          JSON.stringify(decode(JSON.stringify(record)))
      )
        return;
      storage.removeItem(MTALK_APP_UPDATE_RESULT_KEY);
    } catch {}
  };
  return {
    clear,
    save: (record: SavedMtalkAppUpdate) => {
      try {
        storage.setItem(MTALK_APP_UPDATE_RESULT_KEY, JSON.stringify(record));
      } catch {}
    },
    read: (): SavedMtalkAppUpdate | null => {
      try {
        const raw = storage.getItem(MTALK_APP_UPDATE_RESULT_KEY);
        if (raw === null) return null;
        const record = Option.getOrNull(
          Option.filter(
            decode(raw),
            (saved) => saved.savedAt <= now() && now() - saved.savedAt < MAX_AGE_MS,
          ),
        );
        if (!record) clear();
        return record;
      } catch {
        return null;
      }
    },
  };
}

export async function updateMtalkAppFromSettings(target: MtalkAppUpdateTarget) {
  const release = acquireMtalkAppUpdate("settings");
  if (!release) {
    showMtalkAppUpdateBusy();
    return null;
  }
  const storage = mtalkAppUpdateStorage();
  let saved: SavedMtalkAppUpdate | undefined;
  try {
    const outcome = await applyAndWaitForMtalkUpdate(target, mtalkAppUpdateDependencies, {
      onStarted: (confirmed) => {
        if (!confirmed) return;
        saved = {
          target,
          previousTag: target.previousTag ?? null,
          savedAt: appUpdateClock.now(),
          failures: [],
        };
        storage.save(saved);
      },
    });
    showMtalkAppUpdateResult(
      outcome.failure
        ? [{ environmentId: target.environmentId, label: target.label, message: outcome.failure }]
        : [],
      outcome.failure ? undefined : target,
    );
    if (saved) storage.clear(saved);
    return await checkMtalkAppUpdate(target.environmentId);
  } finally {
    release();
  }
}

export async function runMtalkFleetUpdate(run: () => Promise<unknown>) {
  const release = acquireMtalkAppUpdate("everything");
  if (!release) {
    showMtalkAppUpdateBusy();
    return;
  }
  try {
    await run();
  } finally {
    release();
  }
}
