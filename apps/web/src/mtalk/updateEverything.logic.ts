import type { EnvironmentId, MtalkUpdateCheckResult } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

export interface MtalkAppUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly tag: string;
  readonly local: boolean;
}

export interface MtalkAppUpdateMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly canApply: boolean;
  readonly local: boolean;
  readonly check: MtalkUpdateCheckResult | null;
}

export function collectMtalkAppUpdates(
  machines: ReadonlyArray<MtalkAppUpdateMachine>,
  resolve: MessageResolver = m,
) {
  const targets: MtalkAppUpdateTarget[] = [];
  const skipped: Array<{ environmentId: EnvironmentId; label: string; reason: string }> = [];
  for (const machine of machines) {
    if (!machine.connected) continue;
    const check = machine.check;
    if (check !== null && check.current.platform !== "darwin") continue;
    const reason = !machine.canApply
      ? resolve(msg("no permission"))
      : check !== null && !check.current.canSelfUpdate
        ? resolve(msg("needs a manual update"))
        : null;
    if (reason !== null) {
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    } else if (check?.updateAvailable && check.latestTag) {
      targets.push({
        environmentId: machine.environmentId,
        label: machine.label,
        tag: check.latestTag,
        local: machine.local,
      });
    }
  }
  return { targets: targets.toSorted((a, b) => Number(a.local) - Number(b.local)), skipped };
}

export function mtalkAppUpdateLanded(
  targetTag: string,
  reconnected: boolean,
  check: MtalkUpdateCheckResult | null,
): boolean {
  return reconnected && check?.current.releaseTag === targetTag;
}

export function mtalkAppUpdateTimeout(tag: string, resolve: MessageResolver = m): string {
  return resolve(msg`did not come back on ${{ tag }}`);
}
