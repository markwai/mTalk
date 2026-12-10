import { RegistryContext } from "@effect/atom-react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { EnvironmentId, type MtalkUpdateCheckResult } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { useMtalkAppUpdates } from "./useMtalkAppUpdates";

const mocks = vi.hoisted(() => ({
  check: vi.fn<(id: EnvironmentId) => Promise<import("./updateEverything.logic").MtalkAppCheck>>(),
  initial: () => {},
}));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({
    environments: ["fast", "slow"].map((id) => ({
      environmentId: id,
      label: id,
      connection: { phase: "connected" },
      serverConfig: { environment: { platform: { os: "darwin" } } },
    })),
  }),
}));
vi.mock("~/state/session", async () => {
  const { Atom } = await import("effect/reactivity");
  const states = Atom.make([]);
  return { environmentSessionStatesAtom: () => states, sessionHasScope: () => true };
});
vi.mock("~/state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  return { localEnvironmentIdAtom: Atom.make(null) };
});
vi.mock("./updateEverythingRun", () => ({ runMtalkUpdateEverything: vi.fn() }));
vi.mock("./appUpdateRuntime", async () => {
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry } = await import("~/rpc/atomRegistry");
  const { createMtalkAppUpdatePoller } = await import("./appUpdatePoller");
  const checks = Atom.make<
    ReadonlyMap<EnvironmentId, import("./updateEverything.logic").MtalkAppCheck>
  >(new Map()).pipe(Atom.keepAlive);
  return {
    mtalkAppChecksAtom: checks,
    mtalkAppUpdatePoller: createMtalkAppUpdatePoller({
      check: (id) => mocks.check(id),
      publish: (id, result) =>
        appAtomRegistry.update(checks, (previous) => new Map(previous).set(id, result)),
      clock: {
        now: () => 0,
        schedule: (callback, ms) => {
          if (ms === 4_000) mocks.initial = callback;
          return () => {};
        },
      },
    }),
  };
});

function Consumer({ name }: { readonly name: string }) {
  const updates = useMtalkAppUpdates(true, false);
  return <div aria-label={name}>{updates.targets.map((target) => target.label).join(", ")}</div>;
}

it("two mounted consumers share checks and retain the slow Mac after the fast result rerenders them", async () => {
  mocks.check.mockReset();
  const slow = Promise.withResolvers<import("./updateEverything.logic").MtalkAppCheck>();
  const check: MtalkUpdateCheckResult = {
    current: {
      releaseTag: "old",
      commit: null,
      builtAt: null,
      releaseRepo: "markwai/mTalk",
      arch: "arm64",
      platform: "darwin",
      canSelfUpdate: true,
    },
    latestTag: "new",
    latestTitle: null,
    latestPublishedAt: null,
    latestNotes: null,
    releaseUrl: null,
    assetUrl: null,
    checksumsUrl: null,
    updateAvailable: true,
    checkedAt: "2026-12-10T00:00:00Z",
  };
  mocks.check.mockImplementation((id) =>
    id === EnvironmentId.make("slow")
      ? slow.promise
      : Promise.resolve({ status: "success", value: check }),
  );
  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <Consumer name="first" />
      <Consumer name="second" />
    </RegistryContext>,
  );
  await act(() => mocks.initial());
  await expect.element(screen.getByLabelText("first")).toHaveTextContent("fast");
  expect(mocks.check).toHaveBeenCalledTimes(2);
  await act(() => slow.resolve({ status: "success", value: check }));
  await expect.element(screen.getByLabelText("first")).toHaveTextContent("fast, slow");
  await expect.element(screen.getByLabelText("second")).toHaveTextContent("fast, slow");
  expect(mocks.check.mock.calls.map(([id]) => id)).toEqual(["fast", "slow"]);
});
