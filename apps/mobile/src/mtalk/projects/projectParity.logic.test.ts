import type { ProjectParityState } from "@t3tools/client-runtime/mtalk/projectParity";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { parityRowSummary, shownParityMachines } from "./projectParity.logic";

const machines = ["alpha", "beta", "gamma", "delta"].map((id) => ({
  environmentId: EnvironmentId.make(id),
}));

it("remembers three unique machines and fills removed choices from the saved fleet", () => {
  expect(shownParityMachines(machines, ["gone", "delta", "delta", "beta"])).toEqual([
    machines[3],
    machines[1],
    machines[0],
  ]);
  expect(shownParityMachines(machines, [], new Set([machines[3]!.environmentId]))).toEqual([
    machines[0],
    machines[1],
    machines[3],
  ]);
  expect(shownParityMachines(machines, [], new Set([machines[2]!.environmentId]))).toEqual(
    machines.slice(0, 3),
  );
});

it("judges missing and the row's Add action only on the shown machines", () => {
  const states = new Map<EnvironmentId, ProjectParityState>(
    machines.map((machine, index) => [
      machine.environmentId,
      index === 3 ? { kind: "missing", reason: "can-add" } : { kind: "present", projects: [] },
    ]),
  );
  expect(parityRowSummary(states, shownParityMachines(machines, [])).missing).toEqual([]);
  const shown = shownParityMachines(machines, ["delta"]);
  expect(parityRowSummary(states, shown).add).toBe(machines[3]);
  states.set(machines[1]!.environmentId, { kind: "offline", projects: [] });
  const summary = parityRowSummary(states, shown);
  expect(summary.missing).toHaveLength(2);
  expect(summary.add).toBeUndefined();
  expect(summary.attention?.state.kind).toBe("offline");
});

it("does not offer Add for an unknown or forbidden missing machine", () => {
  for (const state of [{ kind: "unknown" }, { kind: "missing", reason: "not-allowed" }] as const) {
    const summary = parityRowSummary(new Map([[machines[0]!.environmentId, state]]), machines);
    expect(summary.add).toBeUndefined();
    expect(summary.attention?.state).toBe(state);
  }
});
