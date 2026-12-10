import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import {
  mtalkAppUpdateTimeout,
  type MtalkAppCheck,
  type MtalkAppUpdateTarget,
} from "./updateEverything.logic";

export const APP_APPLY_TIMEOUT_MS = 30 * 60_000;
export const APP_LANDING_TIMEOUT_MS = 10 * 60_000;
export const APP_CHECK_RETRY_MS = 30_000;

export const appUpdateClock = {
  now: () => Date.now(),
  schedule: (callback: () => void, delay: number) => {
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  },
};

export interface AppUpdateDependencies {
  readonly clock: typeof appUpdateClock;
  readonly apply: (
    target: MtalkAppUpdateTarget,
    signal: AbortSignal,
  ) => Promise<{ readonly started: boolean; readonly message: string }>;
  readonly check: (environmentId: EnvironmentId, signal: AbortSignal) => Promise<MtalkAppCheck>;
  readonly subscribe: (
    environmentId: EnvironmentId,
    listener: (connected: boolean) => void,
  ) => () => void;
  readonly nudgeReconnect: (environmentId: EnvironmentId) => () => void;
}

export interface AppUpdateOutcome {
  readonly started: boolean;
  readonly failure: string | null;
}

export function applyAndWaitForMtalkUpdate(
  target: MtalkAppUpdateTarget,
  deps: AppUpdateDependencies,
  resuming = false,
): Promise<AppUpdateOutcome> {
  return new Promise((finish) => {
    const controller = new AbortController();
    let settled = false;
    let started = false;
    let connected = !resuming;
    let sawDisconnect = resuming;
    let reconnected = false;
    let generation = 0;
    let checkingGeneration: number | null = null;
    let retryAt = -Infinity;
    let stopDeadline = () => {};
    let stopRetry = () => {};
    let stopNudge = () => {};
    let unsubscribe = () => {};
    const settle = (failure: string | null) => {
      if (settled) return;
      settled = true;
      controller.abort();
      stopDeadline();
      stopRetry();
      stopNudge();
      unsubscribe();
      finish({ started, failure });
    };
    const verify = async () => {
      if (settled || !started || !reconnected || !connected || checkingGeneration === generation)
        return;
      const delay = retryAt - deps.clock.now();
      if (delay > 0) {
        stopRetry();
        stopRetry = deps.clock.schedule(() => void verify(), delay);
        return;
      }
      const checking = generation;
      checkingGeneration = checking;
      const result = await deps
        .check(target.environmentId, controller.signal)
        .catch(() => ({ status: "failed" as const }));
      if (checkingGeneration === checking) checkingGeneration = null;
      if (settled || checking !== generation || !connected) return;
      if (result.status === "failed") {
        retryAt = deps.clock.now() + APP_CHECK_RETRY_MS;
        stopRetry = deps.clock.schedule(() => void verify(), APP_CHECK_RETRY_MS);
        return;
      }
      const tag = result.value.current.releaseTag ?? m(msg("unknown build"));
      settle(
        tag === target.tag
          ? null
          : m(msg`came back on ${{ tag }} instead of ${{ expected: target.tag }}`),
      );
    };
    unsubscribe = deps.subscribe(target.environmentId, (next) => {
      if (!next && connected) {
        generation += 1;
        sawDisconnect = true;
        reconnected = false;
        stopRetry();
      } else if (next && !connected && sawDisconnect) {
        reconnected = true;
      }
      connected = next;
      void verify();
    });
    const startLanding = () => {
      started = true;
      stopDeadline();
      stopDeadline = deps.clock.schedule(
        () => settle(mtalkAppUpdateTimeout(target.tag)),
        APP_LANDING_TIMEOUT_MS,
      );
      stopNudge = deps.nudgeReconnect(target.environmentId);
      void verify();
    };
    if (resuming) {
      startLanding();
    } else {
      stopDeadline = deps.clock.schedule(
        () =>
          settle(
            m(
              msg(
                "Download and preparation did not finish within 30 minutes; the update may still be running.",
              ),
            ),
          ),
        APP_APPLY_TIMEOUT_MS,
      );
      void deps.apply(target, controller.signal).then(
        (result) => {
          if (settled) return;
          if (!result.started) settle(result.message);
          else startLanding();
        },
        (error: unknown) => settle(error instanceof Error ? error.message : String(error)),
      );
    }
  });
}

export interface AppUpdateFailure {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly message: string;
}

export interface SavedMtalkAppUpdate {
  readonly savedAt: number;
  readonly target: MtalkAppUpdateTarget;
  readonly failures: ReadonlyArray<AppUpdateFailure>;
}

export async function runMtalkAppUpdates(input: {
  readonly targets: ReadonlyArray<MtalkAppUpdateTarget>;
  readonly updateProviders: () => Promise<ReadonlyArray<AppUpdateFailure>>;
  readonly applyAndWait: (target: MtalkAppUpdateTarget) => Promise<AppUpdateOutcome>;
  readonly save: (record: SavedMtalkAppUpdate) => void;
  readonly clearSaved: () => void;
  readonly now: () => number;
  readonly beforeLocalRestart: (failures: ReadonlyArray<AppUpdateFailure>) => void;
  readonly startApps: (failures: ReadonlyArray<AppUpdateFailure>) => void;
  readonly startApp: (target: MtalkAppUpdateTarget) => void;
  readonly settleApp: (
    target: MtalkAppUpdateTarget,
    failures: ReadonlyArray<AppUpdateFailure>,
  ) => void;
}) {
  const failures = [...(await input.updateProviders())];
  input.startApps(failures);
  for (const target of input.targets.toSorted((a, b) => Number(a.local) - Number(b.local))) {
    if (target.local) {
      input.beforeLocalRestart(failures);
      input.save({ savedAt: input.now(), target, failures: [...failures] });
    }
    input.startApp(target);
    const outcome = await input.applyAndWait(target);
    if (target.local) input.clearSaved();
    if (outcome.failure)
      failures.push({
        environmentId: target.environmentId,
        label: target.label,
        message: outcome.failure,
      });
    input.settleApp(target, failures);
  }
  return failures;
}

export function getMtalkAppUpdateToast(
  failures: ReadonlyArray<AppUpdateFailure>,
  landed?: { readonly label: string; readonly tag: string },
) {
  const lines = failures.map(({ label, message }) =>
    m(msg`${{ machine: label }}: ${{ failure: message }}`),
  );
  if (landed) lines.push(m(msg`${{ machine: landed.label }} updated to ${{ tag: landed.tag }}`));
  return {
    type: failures.length > 0 ? ("error" as const) : ("success" as const),
    title: failures.length > 0 ? m(msg("Some updates failed")) : m(msg("Updates finished")),
    ...(lines.length > 0 ? { description: lines.join("\n") } : {}),
  };
}
