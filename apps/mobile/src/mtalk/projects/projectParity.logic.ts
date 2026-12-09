import {
  parityStateIsMissing,
  type ProjectParityState,
} from "@t3tools/client-runtime/mtalk/projectParity";
import type { EnvironmentId } from "@t3tools/contracts";

export function shownParityMachines<T extends { readonly environmentId: EnvironmentId }>(
  machines: readonly T[],
  saved: readonly string[],
  selectedIds: ReadonlySet<EnvironmentId> | null = null,
) {
  const orderedIds = [...new Set([...saved, ...machines.map((machine) => machine.environmentId)])];
  const shown = orderedIds
    .flatMap((id) => machines.filter((machine) => machine.environmentId === id))
    .slice(0, 3);
  const selected =
    selectedIds?.size === 1
      ? machines.find((machine) => selectedIds.has(machine.environmentId))
      : undefined;
  return selected && !shown.includes(selected) ? [...shown.slice(0, -1), selected] : shown;
}

export function parityRowSummary<T extends { readonly environmentId: EnvironmentId }>(
  states: ReadonlyMap<EnvironmentId, ProjectParityState>,
  shown: readonly T[],
) {
  const entries = shown.flatMap((machine) => {
    const state = states.get(machine.environmentId);
    return state ? [{ machine, state }] : [];
  });
  const missing = entries.filter(({ state }) => parityStateIsMissing(state));
  const attention =
    entries.find(({ state }) => state.kind === "cloning") ??
    entries.find(({ state }) => state.kind === "failed") ??
    entries.find(({ state }) => state.kind === "unknown") ??
    entries.find(({ state }) => state.kind === "missing" && state.reason !== "can-add") ??
    entries.find(({ state }) => state.kind === "offline");
  const add =
    missing.length === 1 &&
    missing[0]?.state.kind === "missing" &&
    missing[0].state.reason === "can-add"
      ? missing[0].machine
      : undefined;
  return { missing, attention, add };
}
