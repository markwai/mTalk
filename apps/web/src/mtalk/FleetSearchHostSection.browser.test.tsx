import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import type { FleetSearchRoute } from "@t3tools/client-runtime/mtalk/fleet";
import {
  EnvironmentId,
  MtalkRemoteError,
  type FleetPeerStatus,
  type FleetStatusResult,
  type MtalkProfileStatus,
  type UsageHostChoice,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { confirmDialogsFor } from "../confirmDialog";
import { FleetSearchHostView, type FleetSearchHostCommands } from "./FleetSearchHostSection";

const dialogs = confirmDialogsFor(globalThis.window);
const LAPTOP = EnvironmentId.make("laptop");
const HOST = EnvironmentId.make("host");

const choice = (environmentId: EnvironmentId): UsageHostChoice => ({
  version: 1,
  environmentId,
  label: `${environmentId} Mac`,
  savedAt: "2026-12-08T00:00:00.000Z",
});
const peer = (environmentId: EnvironmentId, overrides: Partial<FleetPeerStatus> = {}) => ({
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
const fleetStatus = (
  input: Pick<FleetStatusResult, "localLabel" | "isSearchHost" | "peers">,
): FleetStatusResult => ({
  localEnvironmentId: LAPTOP,
  config: {
    maxMirrorBytes: 0,
    defaultCloneRoot: "/repos",
    syncIntervalSeconds: 60,
    repoOverrides: [],
  },
  dbBytes: 0,
  totalThreads: 0,
  totalItems: 0,
  totalRepos: 0,
  ...input,
});
const profile = (macs: ReadonlyArray<EnvironmentId>): MtalkProfileStatus => ({
  signedIn: true,
  githubClientId: null,
  githubAppSlug: null,
  ownerGithubId: null,
  ownerLogin: null,
  configRepo: null,
  availableRepos: [],
  requireDeviceApproval: false,
  lastSyncedAt: null,
  lastSyncError: null,
  localEnvironmentId: LAPTOP,
  environments: macs.map((environmentId) => ({
    version: 1,
    environmentId,
    label: `${environmentId} Mac`,
    platform: "darwin",
    endpoints: [],
    updatedAt: "2026-12-08T00:00:00.000Z",
  })),
});

function harness(input: {
  readonly route: FleetSearchRoute;
  readonly status: FleetStatusResult;
  readonly macs?: ReadonlyArray<EnvironmentId>;
  readonly failSet?: string;
}) {
  const calls: Array<{ readonly command: string; readonly value: unknown }> = [];
  const commands: FleetSearchHostCommands = {
    fetchStatus: async (value) => {
      calls.push({ command: "status", value });
      return AsyncResult.success(input.status);
    },
    fetchProfile: async (value) => {
      calls.push({ command: "profile", value });
      return AsyncResult.success(profile(input.macs ?? [LAPTOP, HOST]));
    },
    setHost: async (value) => {
      calls.push({ command: "set", value });
      return input.failSet
        ? AsyncResult.failure(Cause.fail(new MtalkRemoteError({ message: input.failSet })))
        : AsyncResult.success(choice(LAPTOP));
    },
    clearHost: async (value) => {
      calls.push({ command: "clear", value });
      return AsyncResult.success(choice(LAPTOP));
    },
  };
  const view = (refreshTick = 0) => (
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <FleetSearchHostView
        refreshTick={refreshTick}
        primaryEnvironmentId={LAPTOP}
        route={input.route}
        writerId={LAPTOP}
        canManage
        commands={commands}
      />
    </RegistryContext.Provider>
  );
  return { calls, view };
}

/** Stands in for the themed dialog host, answering the next confirmation with `confirmed`. */
async function answerConfirm(confirmed: boolean) {
  await vi.waitFor(() => expect(dialogs.read().status).toBe("confirming"));
  const state = dialogs.read();
  dialogs.respond(state, confirmed);
  dialogs.completeClose(dialogs.read());
  return state;
}

it("says the search host is offline, reads this Mac's index, and confirms before switching host", async () => {
  const { calls, view } = harness({
    route: { environmentId: LAPTOP, host: choice(HOST), hostStatus: "offline" },
    status: fleetStatus({
      localLabel: "laptop Mac",
      isSearchHost: false,
      peers: [peer(LAPTOP, { isLocal: true })],
    }),
  });
  await using _screen = await render(view());

  await expect
    .element(page.getByText("host Mac is not connected from this device", { exact: false }))
    .toBeVisible();
  await expect.element(page.getByText("Indexed on laptop Mac")).toBeVisible();
  expect(calls.find((call) => call.command === "status")?.value).toEqual({
    environmentId: "laptop",
    input: {},
  });

  using _host = { [Symbol.dispose]: dialogs.subscribe(() => {}) };
  await page.getByRole("button", { name: "Make search host" }).click();
  const asked = await answerConfirm(false);
  expect(asked).toMatchObject({ variant: "default" });
  expect(asked.status === "confirming" ? asked.message : "").toContain(
    "host Mac stops mirroring the other Macs and drops what it mirrored. laptop Mac starts mirroring them",
  );
  expect(calls.some((call) => call.command === "set")).toBe(false);

  await page.getByRole("button", { name: "Make search host" }).click();
  await answerConfirm(true);
  await vi.waitFor(() =>
    expect(calls.find((call) => call.command === "set")?.value).toEqual({
      environmentId: "laptop",
      input: { environmentId: "laptop" },
    }),
  );
});

it("shows what the connected search host mirrored from each Mac, with errors", async () => {
  const { calls, view } = harness({
    route: { environmentId: HOST, host: choice(HOST), hostStatus: "connected" },
    status: fleetStatus({
      localLabel: "host Mac",
      isSearchHost: true,
      peers: [
        peer(HOST, { isLocal: true }),
        peer(LAPTOP, { reachable: false, lastError: "Timed out fetching fleet feed" }),
      ],
    }),
  });
  await using _screen = await render(view());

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

  using _host = { [Symbol.dispose]: dialogs.subscribe(() => {}) };
  await page.getByRole("button", { name: "Use automatic" }).click();
  expect(await answerConfirm(true)).toMatchObject({ variant: "default" });
  await vi.waitFor(() =>
    expect(calls.find((call) => call.command === "clear")?.value).toEqual({
      environmentId: "laptop",
      input: undefined,
    }),
  );
});

it("switches to automatic search host even when the fleet list is empty and shows (automatic) label", async () => {
  const { calls, view } = harness({
    route: { environmentId: LAPTOP, host: choice(HOST), hostStatus: "offline" },
    status: fleetStatus({ localLabel: "laptop Mac", isSearchHost: false, peers: [] }),
    macs: [],
  });
  await using _screen = await render(view());

  using _host = { [Symbol.dispose]: dialogs.subscribe(() => {}) };
  await page.getByRole("button", { name: "Use automatic" }).click();
  expect(await answerConfirm(true)).toMatchObject({ variant: "default" });
  await vi.waitFor(() => expect(calls.some((call) => call.command === "clear")).toBe(true));
});

it("shows (automatic) label and hides Use automatic when search host is automatic", async () => {
  const { view } = harness({
    route: {
      environmentId: HOST,
      host: { ...choice(HOST), automatic: true },
      hostStatus: "connected",
    },
    status: fleetStatus({ localLabel: "host Mac", isSearchHost: true, peers: [] }),
  });
  await using _autoScreen = await render(view(1));
  await expect
    .element(page.getByText("host Mac (automatic) answers fleet search for this device."))
    .toBeVisible();
  expect(page.getByRole("button", { name: "Use automatic" }).query()).toBeNull();
});

it("shows why saving a new search host failed", async () => {
  const { view } = harness({
    route: { environmentId: LAPTOP, host: null, hostStatus: "none" },
    status: fleetStatus({ localLabel: "laptop Mac", isSearchHost: false, peers: [] }),
    failSet: "Sync the fleet before choosing this Mac.",
  });
  await using _screen = await render(view());

  await page.getByRole("button", { name: "Make search host" }).first().click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Sync the fleet before choosing this Mac.");
  expect(page.getByRole("button", { name: "Use automatic" }).query()).toBeNull();
});
