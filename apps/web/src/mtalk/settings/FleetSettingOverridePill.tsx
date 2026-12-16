import {
  describeFleetJoinConflict,
  formatFleetSettingValue,
} from "@t3tools/client-runtime/mtalk/fleetSettings/presentation";
import type { EnvironmentId, FleetSettingsSnapshot } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react";
import { GlobeIcon, LaptopIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import {
  fleetEntryKeysForServerSettings,
  resetFleetSettingOverride,
  setFleetSettingOverride,
} from "./fleetSettingsStore";

export interface FleetSettingEnvironmentSnapshot {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly snapshot: FleetSettingsSnapshot;
}

export function FleetSettingOverridePill({
  environmentId,
  snapshot,
  multiEnvironments,
  settingKeys,
  serverScoped,
  canWrite,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly snapshot: FleetSettingsSnapshot | null;
  readonly multiEnvironments?: readonly FleetSettingEnvironmentSnapshot[];
  readonly settingKeys: readonly string[];
  readonly serverScoped: boolean;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [busy, setBusy] = useState(false);

  if (!serverScoped || settingKeys.length === 0) {
    return null;
  }

  const entryKeys = fleetEntryKeysForServerSettings(settingKeys);

  // Multi-environment ("All environments") read-only indicator.
  if (!environmentId || !snapshot) {
    const fleetEnvs = (multiEnvironments ?? []).filter((env) => env.snapshot.fleetConnected);
    if (fleetEnvs.length === 0) return null;

    if (entryKeys.length === 0) {
      return (
        <span
          data-slot="fleet-setting-local-only-label"
          className="inline-flex items-center gap-1 text-2xs font-normal text-muted-foreground/80"
        >
          <LaptopIcon aria-hidden className="size-3" />
          {gt`This Mac only`}
        </span>
      );
    }

    const conflictingEnvs = fleetEnvs.filter((env) =>
      entryKeys.some((key) => env.snapshot.entries[key]?.status === "pending-join"),
    );
    if (conflictingEnvs.length > 0) {
      const summaries = conflictingEnvs.flatMap((env) =>
        entryKeys.flatMap((key) => {
          const conflict = env.snapshot.joinConflicts.find((c) => c.entryKey === key);
          if (!conflict) return [];
          const view = describeFleetJoinConflict(conflict, {
            liveFleetValue: env.snapshot.entries[key]?.fleetValue,
            resolve: messages,
          });
          return view.lines
            .slice(0, 2)
            .map((line) => `${env.label}: ${line.localDisplay} → ${line.fleetDisplay}`);
        }),
      );
      const tooltip =
        summaries.length > 0
          ? summaries.join(" · ")
          : gt`Differs from your fleet on ${plural(
              { count: conflictingEnvs.length },
              {
                one: part`1 machine`,
                other: part`${{ count: conflictingEnvs.length }} machines`,
              },
            )}.`;

      return (
        <SharedTooltipTrigger
          label={tooltip}
          render={
            <span
              data-slot="fleet-setting-pending-join"
              className="inline-flex items-center text-2xs font-medium text-warning"
            >
              {gt`Differs from fleet`}
            </span>
          }
        />
      );
    }

    const overriddenEnvs = fleetEnvs.filter((env) =>
      entryKeys.some((key) => env.snapshot.entries[key]?.status === "local-override"),
    );
    if (overriddenEnvs.length > 0) {
      const machineNames = overriddenEnvs.map((env) => env.label).join(", ");
      return (
        <SharedTooltipTrigger
          label={gt`Local override on ${{ machines: machineNames }}. Select a single machine to manage overrides.`}
          render={
            <span
              data-slot="fleet-setting-override-summary"
              className="inline-flex items-center gap-1 text-2xs font-normal text-muted-foreground"
            >
              <LaptopIcon aria-hidden className="size-3" />
              {gt`${plural(
                { count: overriddenEnvs.length },
                {
                  one: part`1 local override`,
                  other: part`${{ count: overriddenEnvs.length }} local overrides`,
                },
              )}`}
            </span>
          }
        />
      );
    }

    const anySynced = fleetEnvs.some((env) =>
      entryKeys.some((key) => env.snapshot.entries[key]?.status === "fleet"),
    );
    if (!anySynced) return null;

    return (
      <SharedTooltipTrigger
        label={gt`Synced across your fleet. Select a single machine to override.`}
        render={
          <span
            data-slot="fleet-setting-synced-label"
            className="inline-flex items-center gap-1 text-2xs font-normal text-muted-foreground/80"
          >
            <GlobeIcon aria-hidden className="size-3" />
            {gt`Fleet`}
          </span>
        }
      />
    );
  }

  if (!snapshot.fleetConnected) {
    return null;
  }

  // Strictly local-only server setting (secrets, paths, hardware, access controls).
  if (entryKeys.length === 0) {
    return (
      <span
        data-slot="fleet-setting-local-only-label"
        className="inline-flex items-center gap-1 text-2xs font-normal text-muted-foreground/80"
      >
        <LaptopIcon aria-hidden className="size-3" />
        {gt`This Mac only`}
      </span>
    );
  }

  const states = entryKeys
    .map((key) => ({ key, state: snapshot.entries[key] }))
    .filter((item) => item.state !== undefined);
  if (states.length === 0) return null;

  const overriddenKeys = states
    .filter((item) => item.state?.status === "local-override")
    .map((item) => item.key);
  const notApplicable = states.every((item) => item.state?.status === "not-applicable");
  const pendingJoin = states.some((item) => item.state?.status === "pending-join");
  const pendingSync = states.some((item) => item.state?.pendingSync === true);

  if (notApplicable) {
    return (
      <span
        data-slot="fleet-setting-not-applicable"
        className="inline-flex items-center text-2xs font-normal text-muted-foreground/80"
      >
        {gt`Not available on this Mac`}
      </span>
    );
  }

  if (pendingJoin) {
    const diffSummaries = entryKeys.flatMap((key) => {
      const conflict = snapshot.joinConflicts.find((c) => c.entryKey === key);
      if (!conflict) return [];
      const view = describeFleetJoinConflict(conflict, {
        liveFleetValue: snapshot.entries[key]?.fleetValue,
        resolve: messages,
      });
      return view.lines.slice(0, 2).map((line) => `${line.localDisplay} → ${line.fleetDisplay}`);
    });
    const pendingTooltip =
      diffSummaries.length > 0
        ? gt`Differs from fleet (${{ diff: diffSummaries.join(" · ") }}). Resolve in the banner above.`
        : gt`Differs from fleet. Resolve in the banner above.`;

    return (
      <SharedTooltipTrigger
        label={pendingTooltip}
        render={
          <span
            data-slot="fleet-setting-pending-join"
            className="inline-flex items-center text-2xs font-medium text-warning"
          >
            {gt`Differs from fleet`}
          </span>
        }
      />
    );
  }

  if (overriddenKeys.length > 0) {
    const clearOverride = () => {
      if (!canWrite || busy) return;
      setBusy(true);
      void Promise.all(
        overriddenKeys.map((entryKey) => resetFleetSettingOverride(environmentId, { entryKey })),
      ).finally(() => setBusy(false));
    };

    const firstOverriddenKey = overriddenKeys[0];
    const fleetValue =
      firstOverriddenKey !== undefined
        ? snapshot.entries[firstOverriddenKey]?.fleetValue
        : undefined;
    const fleetValueText =
      firstOverriddenKey !== undefined && fleetValue !== undefined
        ? formatFleetSettingValue(firstOverriddenKey, fleetValue, messages)
        : null;

    const overrideTooltip =
      fleetValueText !== null
        ? canWrite
          ? gt`Overridden on this Mac (Fleet: ${{ value: fleetValueText }}). Click to follow fleet again.`
          : gt`Overridden on this Mac (Fleet: ${{ value: fleetValueText }}).`
        : canWrite
          ? gt`Overridden on this Mac. Click to follow fleet again.`
          : gt`Overridden on this Mac.`;

    return (
      <SharedTooltipTrigger
        label={overrideTooltip}
        render={
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!canWrite || busy}
            data-slot="fleet-setting-override-pill"
            onClick={clearOverride}
          >
            <LaptopIcon aria-hidden className="size-3" />
            <span>{gt`Local only`}</span>
            {canWrite ? <XIcon aria-hidden className="size-3" /> : null}
          </Button>
        }
      />
    );
  }

  const markLocalOverride = () => {
    if (!canWrite || busy) return;
    setBusy(true);
    void Promise.all(
      entryKeys.map((entryKey) =>
        setFleetSettingOverride(environmentId, { entryKey, override: true }),
      ),
    ).finally(() => setBusy(false));
  };

  return (
    <span className="opacity-65 transition-opacity group-hover/settings-row:opacity-100 has-focus-visible:opacity-100">
      <SharedTooltipTrigger
        label={
          pendingSync
            ? gt`Synced with your fleet (saving changes…). Click to keep a local override on this Mac.`
            : canWrite
              ? gt`Synced with your fleet. Click to override on this Mac only.`
              : gt`Synced with your fleet.`
        }
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={!canWrite || busy}
            data-slot="fleet-setting-synced-pill"
            onClick={markLocalOverride}
          >
            <GlobeIcon aria-hidden className="size-3" />
            <span>{pendingSync ? gt`Syncing…` : gt`Fleet`}</span>
          </Button>
        }
      />
    </span>
  );
}
