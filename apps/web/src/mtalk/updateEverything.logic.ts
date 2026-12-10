import type { EnvironmentId, MtalkUpdateCheckResult } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

export interface MtalkAppUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly tag: string;
  readonly local: boolean;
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
      machine.check?.status === "failed"
        ? resolve(msg("could not check for updates"))
        : check?.current.releaseTag?.startsWith("local-")
          ? resolve(msg("local build"))
          : !check?.updateAvailable
            ? null
            : !check.current.canSelfUpdate
              ? resolve(msg("needs a manual update"))
              : machine.permission === "denied"
                ? resolve(msg("no permission"))
                : null;
    if (reason !== null) {
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    } else if (check?.updateAvailable && check.latestTag && machine.permission === "allowed") {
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

export function mtalkAppUpdateTimeout(tag: string, resolve: MessageResolver = m): string {
  return resolve(msg`did not come back on ${{ tag }} within 10 minutes after the restart started`);
}
