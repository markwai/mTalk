import type { EnvironmentId, MtalkUpdateCheckResult } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

export interface MtalkAppUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly tag: string;
  readonly local: boolean;
  readonly previousTag?: string | null | undefined;
}

export type MtalkAppCheck =
  | { readonly status: "success"; readonly value: MtalkUpdateCheckResult }
  | { readonly status: "failed" };

export interface MtalkAppUpdateMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly permission: "allowed" | "denied" | "pending";
  readonly local: boolean;
  readonly check: MtalkAppCheck | null;
}

export function collectMtalkAppUpdates(
  machines: ReadonlyArray<MtalkAppUpdateMachine>,
  resolve: MessageResolver = m,
) {
  const targets: MtalkAppUpdateTarget[] = [];
  const skipped: Array<{ environmentId: EnvironmentId; label: string; reason: string }> = [];
  for (const machine of machines) {
    if (!machine.connected) continue;
    const check = machine.check?.status === "success" ? machine.check.value : null;
    if (check !== null && check.current.platform !== "darwin") continue;
    const reason =
      check !== null && !check.updateAvailable
        ? null
        : machine.permission === "denied"
          ? resolve(msg("no permission"))
          : machine.check?.status === "failed"
            ? resolve(msg("could not check for updates"))
            : check?.current.releaseTag?.startsWith("local-")
              ? resolve(msg("local build"))
              : check?.updateAvailable && !check.current.canSelfUpdate
                ? resolve(msg("needs a manual update"))
                : null;
    if (reason !== null) {
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    } else if (check?.updateAvailable && check.latestTag && machine.permission === "allowed") {
      targets.push({
        environmentId: machine.environmentId,
        label: machine.label,
        tag: check.latestTag,
        local: machine.local,
        previousTag: check.current.releaseTag,
      });
    }
  }
  return { targets: targets.toSorted((a, b) => Number(a.local) - Number(b.local)), skipped };
}

export function mtalkAppUpdateTimeout(tag: string, resolve: MessageResolver = m): string {
  return resolve(msg`did not come back on ${{ tag }} within 10 minutes after the restart started`);
}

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
  ) => Promise<{
    readonly started: boolean;
    readonly message: string;
    readonly outcomeUnknown?: boolean;
  }>;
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
  options: {
    readonly resume?: SavedMtalkAppUpdate;
    readonly onStarted?: (confirmed: boolean) => void;
  } = {},
): Promise<AppUpdateOutcome> {
  return new Promise((finish) => {
    const controller = new AbortController();
    let settled = false;
    let started = false;
    let connected: boolean | undefined;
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
      retryAt = deps.clock.now() + APP_CHECK_RETRY_MS;
      const checking = generation;
      checkingGeneration = checking;
      const result = await deps
        .check(target.environmentId, controller.signal)
        .catch(() => ({ status: "failed" as const }));
      if (checkingGeneration === checking) checkingGeneration = null;
      if (settled || checking !== generation || !connected) return;
      if (
        result.status === "failed" ||
        (options.resume && result.value.current.releaseTag === options.resume.previousTag)
      ) {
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
    const startLanding = (confirmed = true) => {
      started = true;
      if (!options.resume) options.onStarted?.(confirmed);
      stopDeadline();
      if (options.resume && deps.clock.now() >= options.resume.savedAt + APP_LANDING_TIMEOUT_MS) {
        settle(mtalkAppUpdateTimeout(target.tag));
        return;
      }
      stopDeadline = deps.clock.schedule(
        () => settle(mtalkAppUpdateTimeout(target.tag)),
        Math.max(
          0,
          (options.resume?.savedAt ?? deps.clock.now()) + APP_LANDING_TIMEOUT_MS - deps.clock.now(),
        ),
      );
      unsubscribe = deps.subscribe(target.environmentId, (next) => {
        if (connected === undefined) {
          connected = next;
          reconnected = Boolean(options.resume) && next;
        } else if (next !== connected) {
          generation += 1;
          reconnected = next;
          connected = next;
          stopRetry();
        }
        void verify();
      });
      stopNudge = deps.nudgeReconnect(target.environmentId);
      void verify();
    };
    if (options.resume) {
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
      void deps
        .apply(target, controller.signal)
        .then(
          (result) => {
            if (settled) return;
            if (!result.started && !result.outcomeUnknown) settle(result.message);
            else startLanding(!result.outcomeUnknown);
          },
          (error: unknown) => settle(error instanceof Error ? error.message : String(error)),
        )
        .catch((error: unknown) => settle(error instanceof Error ? error.message : String(error)));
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
  readonly previousTag: string | null;
  readonly failures: ReadonlyArray<AppUpdateFailure>;
}

export async function runMtalkAppUpdates(input: {
  readonly targets: ReadonlyArray<MtalkAppUpdateTarget>;
  readonly updateProviders: () => Promise<ReadonlyArray<AppUpdateFailure>>;
  readonly applyAndWait: (
    target: MtalkAppUpdateTarget,
    onStarted: (confirmed: boolean) => void,
  ) => Promise<AppUpdateOutcome>;
  readonly save: (record: SavedMtalkAppUpdate) => void;
  readonly now: () => number;
  readonly startApps: (failures: ReadonlyArray<AppUpdateFailure>) => void;
  readonly startApp: (target: MtalkAppUpdateTarget) => void;
  readonly settleApp: (
    target: MtalkAppUpdateTarget,
    failures: ReadonlyArray<AppUpdateFailure>,
    outcome: AppUpdateOutcome,
  ) => void;
}) {
  const failures = [...(await input.updateProviders())];
  input.startApps(failures);
  for (const target of input.targets.toSorted((a, b) => Number(a.local) - Number(b.local))) {
    const outcome = await input.applyAndWait(target, (confirmed) => {
      if (target.local && confirmed)
        input.save({
          savedAt: input.now(),
          target,
          previousTag: target.previousTag ?? null,
          failures: [...failures],
        });
      input.startApp(target);
    });
    if (outcome.failure)
      failures.push({
        environmentId: target.environmentId,
        label: target.label,
        message: outcome.failure,
      });
    input.settleApp(target, failures, outcome);
  }
  return failures;
}

export function getMtalkAppUpdateToast(
  failures: ReadonlyArray<AppUpdateFailure>,
  landed?:
    | { readonly label: string; readonly tag: string }
    | ReadonlyArray<{ readonly label: string; readonly tag: string }>,
) {
  const lines = failures.map(({ label, message }) =>
    m(msg`${{ machine: label }}: ${{ failure: message }}`),
  );
  for (const target of landed ? (Array.isArray(landed) ? landed : [landed]) : [])
    lines.push(m(msg`${{ machine: target.label }} updated to ${{ tag: target.tag }}`));
  return {
    type: failures.length > 0 ? ("error" as const) : ("success" as const),
    title: failures.length > 0 ? m(msg("Some updates failed")) : m(msg("Updates finished")),
    ...(lines.length > 0 ? { description: lines.join("\n") } : {}),
  };
}

export const APP_UPDATE_INTERVAL_MS = 30 * 60_000;

export function createMtalkAppUpdatePoller(input: {
  readonly check: (environmentId: EnvironmentId) => Promise<MtalkAppCheck>;
  readonly publish: (environmentId: EnvironmentId, result: MtalkAppCheck) => void;
  readonly clock: typeof appUpdateClock;
}) {
  let consumers = 0;
  let initial = true;
  let connected = new Set<EnvironmentId>();
  let stopInitial = () => {};
  let stopInterval = () => {};
  const pending = new Map<EnvironmentId, Promise<void>>();
  const checkOne = (id: EnvironmentId) => {
    const existing = pending.get(id);
    if (existing) return existing;
    const result = input
      .check(id)
      .catch(() => ({ status: "failed" as const }))
      .then((result) => {
        input.publish(id, result);
        pending.delete(id);
      });
    pending.set(id, result);
    return result;
  };
  const refresh = () => Promise.all([...connected].map(checkOne));
  const tick = () => {
    void refresh();
    stopInterval = input.clock.schedule(tick, APP_UPDATE_INTERVAL_MS);
  };
  return {
    refresh,
    retain: () => {
      consumers += 1;
      if (consumers === 1) {
        initial = true;
        stopInitial = input.clock.schedule(() => {
          initial = false;
          void refresh();
        }, 4_000);
        stopInterval = input.clock.schedule(tick, APP_UPDATE_INTERVAL_MS);
      }
      return () => {
        consumers -= 1;
        if (consumers === 0) {
          stopInitial();
          stopInterval();
          connected = new Set();
        }
      };
    },
    setConnected: (ids: ReadonlyArray<EnvironmentId>) => {
      const newlyConnected = ids.filter((id) => !connected.has(id));
      connected = new Set(ids);
      if (consumers > 0 && !initial) for (const id of newlyConnected) void checkOne(id);
    },
  };
}
