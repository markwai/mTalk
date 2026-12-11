import type { EnvironmentId, FleetSettingsSnapshot } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { GlobeIcon, LaptopIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import {
  fleetEntryKeysForServerSettings,
  resetFleetSettingOverride,
  setFleetSettingOverride,
} from "./fleetSettingsStore";

export function FleetSettingOverridePill({
  environmentId,
  snapshot,
  settingKeys,
  serverScoped,
  canWrite,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly snapshot: FleetSettingsSnapshot | null;
  readonly settingKeys: readonly string[];
  readonly serverScoped: boolean;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);

  if (!serverScoped || settingKeys.length === 0 || !environmentId || !snapshot?.fleetConnected) {
    return null;
  }

  const entryKeys = fleetEntryKeysForServerSettings(settingKeys);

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
    return (
      <span
        data-slot="fleet-setting-pending-join"
        className="inline-flex items-center text-2xs font-medium text-warning"
      >
        {gt`Differs from fleet`}
      </span>
    );
  }

  if (overriddenKeys.length > 0) {
    const clearOverride = async () => {
      if (!canWrite || busy) return;
      setBusy(true);
      try {
        for (const entryKey of overriddenKeys) {
          await resetFleetSettingOverride(environmentId, { entryKey });
        }
      } finally {
        setBusy(false);
      }
    };

    return (
      <SharedTooltipTrigger
        label={
          canWrite
            ? gt`Overridden on this Mac. Click to follow fleet again.`
            : gt`Overridden on this Mac.`
        }
        render={
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!canWrite || busy}
            data-slot="fleet-setting-override-pill"
            onClick={() => void clearOverride()}
          >
            <LaptopIcon aria-hidden className="size-3" />
            <span>{gt`Local only`}</span>
            {canWrite ? <XIcon aria-hidden className="size-3" /> : null}
          </Button>
        }
      />
    );
  }

  const markLocalOverride = async () => {
    if (!canWrite || busy) return;
    setBusy(true);
    try {
      for (const entryKey of entryKeys) {
        await setFleetSettingOverride(environmentId, { entryKey, override: true });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="opacity-0 group-hover/settings-row:opacity-100 has-focus-visible:opacity-100">
      <SharedTooltipTrigger
        label={
          pendingSync
            ? gt`Synced with your fleet (saving changes…). Click to keep a local override on this Mac.`
            : gt`Synced with your fleet. Click to override on this Mac only.`
        }
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={!canWrite || busy}
            data-slot="fleet-setting-synced-pill"
            onClick={() => void markLocalOverride()}
          >
            <GlobeIcon aria-hidden className="size-3" />
            <span>{pendingSync ? gt`Syncing…` : gt`Override on this Mac`}</span>
          </Button>
        }
      />
    </span>
  );
}
