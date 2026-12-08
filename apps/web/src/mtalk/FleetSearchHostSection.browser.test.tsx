import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { FleetSearchHostSection } from "./FleetSearchHostSection";

const fixture = vi.hoisted(() => {
  const choice = (environmentId: string) => ({
    version: 1,
    environmentId,
    label: `${environmentId} Mac`,
    savedAt: "2026-12-08T00:00:00.000Z",
  });
  const peer = (environmentId: string, overrides: Record<string, unknown> = {}) => ({
    environmentId,
    label: `${environmentId} Mac`,
    reachable: true,
    isLocal: false,
    lastSyncedAt: "2026-12-08T00:00:00.000Z",
    lastError: null,
    threadCount: 2,
    itemCount: 40,
    oldestItemAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  });
  return {
    choice,
    peer,
    route: { environmentId: "laptop", host: choice("host"), hostStatus: "offline" } as unknown,
    status: {} as unknown,
    calls: [] as Array<{ command: string; value: unknown }>,
  };
});

vi.mock(import("./fleetState"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    fleetSearchRouteAtom: Atom.make(() => fixture.route),
    searchHostWriterAtom: Atom.make(() => "laptop"),
    mtalkFleetEnvironment: {
      statusCommand: "status",
      setSearchHost: { label: "set", permissionAtom: () => Atom.make(() => true) },
      clearSearchHost: "clear",
    },
  } as never;
});
vi.mock(
  import("./remoteState"),
  async () =>
    ({
      mtalkRemoteEnvironment: { profileStatusCommand: "profile" },
    }) as never,
);
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => "laptop" as never,
}));
// Like the real hook under React Compiler, each command keeps one function identity.
const commands = new Map<string, (value: unknown) => Promise<unknown>>();
vi.mock(import("../state/use-atom-command"), async () => ({
  useAtomCommand: ((command: unknown) => {
    const name =
      typeof command === "string" ? command : (command as { readonly label: string }).label;
    const existing = commands.get(name);
    if (existing) return existing;
    const run = (value: unknown) => runCommand(name, value);
    commands.set(name, run);
    return run;
  }) as never,
}));

async function runCommand(name: string, value: unknown) {
  fixture.calls.push({ command: name, value });
  if (name === "status") return { _tag: "Success", value: fixture.status };
  if (name === "profile") {
    return {
      _tag: "Success",
      value: {
        environments: ["laptop", "host"].map((id) => ({
          version: 1,
          environmentId: id,
          label: `${id} Mac`,
          platform: "darwin",
          endpoints: [],
          updatedAt: "2026-12-08T00:00:00.000Z",
        })),
      },
    };
  }
  return { _tag: "Success", value: fixture.choice("laptop") };
}

it("says the search host is offline, reads this Mac's index, and saves a new host", async () => {
  fixture.calls.length = 0;
  fixture.route = { environmentId: "laptop", host: fixture.choice("host"), hostStatus: "offline" };
  fixture.status = {
    localLabel: "laptop Mac",
    isSearchHost: false,
    peers: [fixture.peer("laptop", { isLocal: true })],
  };
  await using _screen = await render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <FleetSearchHostSection refreshTick={0} />
    </RegistryContext.Provider>,
  );

  await expect
    .element(page.getByText("host Mac is not connected from this device", { exact: false }))
    .toBeVisible();
  await expect.element(page.getByText("Indexed on laptop Mac")).toBeVisible();
  expect(fixture.calls.find((call) => call.command === "status")?.value).toEqual({
    environmentId: "laptop",
    input: {},
  });

  await page.getByRole("combobox", { name: "Search host" }).selectOptions("laptop Mac");
  await vi.waitFor(() =>
    expect(fixture.calls.find((call) => call.command === "set")?.value).toEqual({
      environmentId: "laptop",
      input: { environmentId: "laptop" },
    }),
  );
});

it("shows what the connected search host mirrored from each Mac, with errors", async () => {
  fixture.calls.length = 0;
  fixture.route = { environmentId: "host", host: fixture.choice("host"), hostStatus: "connected" };
  fixture.status = {
    localLabel: "host Mac",
    isSearchHost: true,
    peers: [
      fixture.peer("host", { isLocal: true }),
      fixture.peer("laptop", { reachable: false, lastError: "Timed out fetching fleet feed" }),
    ],
  };
  await using _screen = await render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <FleetSearchHostSection refreshTick={0} />
    </RegistryContext.Provider>,
  );

  await expect.element(page.getByText("Mirrored on host Mac")).toBeVisible();
  await expect
    .element(page.getByText("host Mac answers fleet search for this device."))
    .toBeVisible();
  await expect.element(page.getByText("Asleep · cached")).toBeVisible();
  await expect.element(page.getByText("Timed out fetching fleet feed")).toBeVisible();
  await expect.element(page.getByText("42 rows", { exact: false }).first()).toBeVisible();

  await page.getByRole("combobox", { name: "Search host" }).selectOptions("No search host");
  await vi.waitFor(() =>
    expect(fixture.calls.find((call) => call.command === "clear")?.value).toEqual({
      environmentId: "laptop",
      input: undefined,
    }),
  );
});
