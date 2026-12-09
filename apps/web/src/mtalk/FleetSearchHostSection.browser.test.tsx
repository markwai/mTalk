import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import {
  completeConfirmDialogClose,
  readConfirmDialogState,
  respondToConfirmDialog,
  subscribeConfirmDialogHost,
} from "../confirmDialog";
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
    macs: ["laptop", "host"],
    failSet: null as string | null,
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
        environments: fixture.macs.map((id) => ({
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
  if (name === "set" && fixture.failSet) {
    return { _tag: "Failure", cause: Cause.fail(new Error(fixture.failSet)) };
  }
  return { _tag: "Success", value: fixture.choice("laptop") };
}

/** Stands in for the themed dialog host, answering the next confirmation with `confirmed`. */
async function answerConfirm(confirmed: boolean) {
  await vi.waitFor(() => expect(readConfirmDialogState().status).toBe("confirming"));
  const state = readConfirmDialogState();
  respondToConfirmDialog(confirmed);
  completeConfirmDialogClose();
  return state;
}

function reset(route: unknown, status: unknown) {
  fixture.calls.length = 0;
  fixture.route = route;
  fixture.status = status;
  fixture.macs = ["laptop", "host"];
  fixture.failSet = null;
}

it("says the search host is offline, reads this Mac's index, and confirms before switching host", async () => {
  reset(
    { environmentId: "laptop", host: fixture.choice("host"), hostStatus: "offline" },
    {
      localLabel: "laptop Mac",
      isSearchHost: false,
      peers: [fixture.peer("laptop", { isLocal: true })],
    },
  );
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

  using _host = { [Symbol.dispose]: subscribeConfirmDialogHost(() => {}) };
  await page.getByRole("button", { name: "Make search host" }).click();
  const asked = await answerConfirm(false);
  expect(asked).toMatchObject({ variant: "default" });
  expect(asked.status === "confirming" ? asked.message : "").toContain(
    "host Mac stops mirroring the other Macs and drops what it mirrored. laptop Mac starts mirroring them",
  );
  expect(fixture.calls.some((call) => call.command === "set")).toBe(false);

  await page.getByRole("button", { name: "Make search host" }).click();
  await answerConfirm(true);
  await vi.waitFor(() =>
    expect(fixture.calls.find((call) => call.command === "set")?.value).toEqual({
      environmentId: "laptop",
      input: { environmentId: "laptop" },
    }),
  );
});

it("shows what the connected search host mirrored from each Mac, with errors", async () => {
  reset(
    { environmentId: "host", host: fixture.choice("host"), hostStatus: "connected" },
    {
      localLabel: "host Mac",
      isSearchHost: true,
      peers: [
        fixture.peer("host", { isLocal: true }),
        fixture.peer("laptop", { reachable: false, lastError: "Timed out fetching fleet feed" }),
      ],
    },
  );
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
  await expect
    .element(
      page
        .getByText(new Date("2026-11-01T00:00:00.000Z").toLocaleDateString(), { exact: false })
        .first(),
    )
    .toBeVisible();

  using _host = { [Symbol.dispose]: subscribeConfirmDialogHost(() => {}) };
  await page.getByRole("button", { name: "Use automatic" }).click();
  expect(await answerConfirm(true)).toMatchObject({ variant: "default" });
  await vi.waitFor(() =>
    expect(fixture.calls.find((call) => call.command === "clear")?.value).toEqual({
      environmentId: "laptop",
      input: undefined,
    }),
  );
});

it("switches to automatic search host even when the fleet list is empty and shows (automatic) label", async () => {
  reset(
    { environmentId: "laptop", host: fixture.choice("host"), hostStatus: "offline" },
    { localLabel: "laptop Mac", isSearchHost: false, peers: [] },
  );
  fixture.macs = [];
  await using _screen = await render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <FleetSearchHostSection refreshTick={0} />
    </RegistryContext.Provider>,
  );

  using _host = { [Symbol.dispose]: subscribeConfirmDialogHost(() => {}) };
  await page.getByRole("button", { name: "Use automatic" }).click();
  expect(await answerConfirm(true)).toMatchObject({ variant: "default" });
  await vi.waitFor(() => expect(fixture.calls.some((call) => call.command === "clear")).toBe(true));
});

it("shows (automatic) label and hides Use automatic when search host is automatic", async () => {
  reset(
    {
      environmentId: "host",
      host: { ...fixture.choice("host"), automatic: true },
      hostStatus: "connected",
    },
    { localLabel: "host Mac", isSearchHost: true, peers: [] },
  );
  await using _autoScreen = await render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <FleetSearchHostSection refreshTick={1} />
    </RegistryContext.Provider>,
  );
  await expect
    .element(page.getByText("host Mac (automatic) answers fleet search for this device."))
    .toBeVisible();
  expect(page.getByRole("button", { name: "Use automatic" }).query()).toBeNull();
});

it("shows why saving a new search host failed", async () => {
  reset(
    { environmentId: "laptop", host: null, hostStatus: "none" },
    { localLabel: "laptop Mac", isSearchHost: false, peers: [] },
  );
  fixture.failSet = "Sync the fleet before choosing this Mac.";
  await using _screen = await render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <FleetSearchHostSection refreshTick={0} />
    </RegistryContext.Provider>,
  );

  await page.getByRole("button", { name: "Make search host" }).first().click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Sync the fleet before choosing this Mac.");
  expect(page.getByRole("button", { name: "Use automatic" }).query()).toBeNull();
});
