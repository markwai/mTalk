import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { FleetSettingsPanel } from "./FleetSettingsPanel";

const fixture = vi.hoisted(() => ({
  route: {} as unknown,
  repos: [] as Array<string>,
  failSyncOn: null as string | null,
  failStatus: false,
  failCatalogCommand: null as string | null,
  failUpdateConfig: false,
  calls: [] as Array<{ command: string; value: { environmentId: string } }>,
  toasts: [] as Array<{ type: string; title: string; description?: string }>,
}));

vi.mock(import("./fleetState"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    fleetSearchRouteAtom: Atom.make(() => fixture.route),
    mtalkFleetEnvironment: {
      statusCommand: "status",
      listReposCommand: "repos",
      updateConfig: "update-config",
      syncNow: "sync",
      upsertRepo: "upsert",
      importReposJson: "import",
      ensureRepo: "ensure",
    },
  } as never;
});
vi.mock(import("./FleetSearchHostSection"), async () => ({
  FleetSearchHostSection: () => null,
}));
vi.mock(import("../components/ui/toast"), async (original) => ({
  ...(await original()),
  toastManager: {
    add: (toast: (typeof fixture.toasts)[number]) => {
      fixture.toasts.push(toast);
      return "toast";
    },
  } as never,
}));
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => "laptop" as never,
}));
// Like the real hook under React Compiler, each command keeps one function identity.
const commands = new Map<string, (value: unknown) => Promise<unknown>>();
vi.mock(import("../state/use-atom-command"), async () => ({
  useAtomCommand: ((command: string) => {
    const existing = commands.get(command);
    if (existing) return existing;
    const run = async (value: { environmentId: string; input: { repository?: string } }) => {
      fixture.calls.push({ command, value });
      if (command === fixture.failCatalogCommand) {
        return { _tag: "Failure", cause: Cause.fail(new Error("Catalog unavailable")) };
      }
      if (command === "upsert" && value.input.repository)
        fixture.repos.push(value.input.repository);
      if (command === "repos") {
        return {
          _tag: "Success",
          value: {
            defaultCloneRoot: "~/Documents",
            repos: fixture.repos.map((repository) => ({
              repository,
              remoteUrl: null,
              title: repository,
              defaultBranch: null,
              dir: null,
              path: null,
              skip: false,
              presentOn: [],
            })),
          },
        };
      }
      if (command === "sync") {
        if (fixture.failSyncOn === value.environmentId) {
          return { _tag: "Failure", cause: new Error("unreachable") };
        }
        return {
          _tag: "Success",
          value: { indexedLocalThreads: 3, indexedLocalItems: 9, syncedPeers: 2, failedPeers: 0 },
        };
      }
      if (command === "status") {
        if (fixture.failStatus) return { _tag: "Failure", cause: new Error("status failed") };
        return {
          _tag: "Success",
          value: {
            environmentId: value.environmentId,
            label: value.environmentId,
            isSearchHost: false,
            dbBytes: 1024,
            totalThreads: 3,
            totalItems: 9,
            totalRepos: fixture.repos.length,
            config: {
              maxMirrorBytes: 100 * 1024 * 1024,
              defaultCloneRoot: "~/mTalk",
              syncIntervalSeconds: 60,
            },
            peers: [],
          },
        };
      }
      if (command === "update-config" && fixture.failUpdateConfig) {
        return { _tag: "Failure", cause: Cause.fail(new Error("Expected string")) };
      }
      return { _tag: "Success", value: {} };
    };
    commands.set(command, run as never);
    return run;
  }) as never,
}));

const hostRoute = {
  environmentId: "host",
  host: { version: 1, environmentId: "host", label: "host Mac", savedAt: "" },
  hostStatus: "connected",
};

function reset(route: unknown) {
  fixture.route = route;
  fixture.repos = [];
  fixture.failSyncOn = null;
  fixture.failStatus = false;
  fixture.failCatalogCommand = null;
  fixture.failUpdateConfig = false;
  fixture.calls.length = 0;
  fixture.toasts.length = 0;
}

const mount = () =>
  render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <FleetSettingsPanel />
    </RegistryContext.Provider>,
  );

it("reads the catalog from this Mac, so an added repo shows at once", async () => {
  reset(hostRoute);
  await using _screen = await mount();

  const input = page.getByPlaceholder("owner/repo");
  const add = page.getByRole("button", { name: "Add repository" });
  await input.fill("example/new-repo");
  fixture.failCatalogCommand = "upsert";
  await add.click();
  await vi.waitFor(() =>
    expect(fixture.toasts).toMatchObject([{ type: "error", description: "Catalog unavailable" }]),
  );
  await expect.element(input).toHaveValue("example/new-repo");
  fixture.failCatalogCommand = null;
  await add.click();
  await expect.element(page.getByText("example/new-repo")).toBeVisible();
  const reads = fixture.calls.filter((call) => call.command === "repos");
  expect(reads.length).toBeGreaterThan(1);
  expect(reads.every((call) => call.value.environmentId === "laptop")).toBe(true);

  fixture.failCatalogCommand = "repos";
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("Could not load repositories.");
  await expect.element(page.getByRole("button", { name: "Clone here" })).not.toBeInTheDocument();
  fixture.failCatalogCommand = null;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.element(page.getByText("example/new-repo")).toBeVisible();
});

/** Mounts the panel for `route`, presses Sync now and returns the one toast it shows. */
async function syncNowWith(route: unknown, failSyncOn: string | null = null) {
  reset(route);
  fixture.failSyncOn = failSyncOn;
  await using _screen = await mount();
  await page.getByRole("button", { name: "Sync now" }).click();
  await vi.waitFor(() => expect(fixture.toasts).toHaveLength(1));
  return {
    toast: fixture.toasts[0],
    synced: fixture.calls
      .filter((call) => call.command === "sync")
      .map((call) => call.value.environmentId),
  };
}

it("says when the search host did not sync instead of reporting zero peers", async () => {
  expect(await syncNowWith(hostRoute, "host")).toEqual({
    toast: expect.objectContaining({
      type: "warning",
      title: "Search host host Mac did not sync",
    }),
    synced: ["laptop", "host"],
  });
  expect(
    (await syncNowWith({ ...hostRoute, environmentId: "laptop", hostStatus: "offline" })).toast,
  ).toMatchObject({ type: "warning", title: "Search host host Mac did not sync" });
  expect((await syncNowWith(hostRoute, "laptop")).toast).toMatchObject({
    type: "error",
    title: "Fleet sync failed",
  });
  expect((await syncNowWith(hostRoute)).toast).toMatchObject({
    type: "success",
    description: "3 local threads updated · 2 peers synced",
  });
});

it("omits an untouched clone folder and sends null to clear an edited override", async () => {
  reset(hostRoute);
  await using _screen = await mount();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  expect(fixture.calls.find((call) => call.command === "update-config")?.value).toMatchObject({
    input: {},
  });
  expect(fixture.calls.find((call) => call.command === "update-config")?.value).not.toHaveProperty(
    "input.defaultCloneRoot",
  );
  await page.getByRole("textbox", { name: "Default clone folder" }).fill("~/Pinned");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  expect(
    fixture.calls.filter((call) => call.command === "update-config").at(-1)?.value,
  ).toHaveProperty("input.defaultCloneRoot", "~/Pinned");
  await page.getByRole("textbox", { name: "Default clone folder" }).fill("");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  expect(
    fixture.calls.filter((call) => call.command === "update-config").at(-1)?.value,
  ).toHaveProperty("input.defaultCloneRoot", null);
});

it("reports a rejected save instead of claiming the settings were saved", async () => {
  reset(hostRoute);
  fixture.failUpdateConfig = true;
  await using _screen = await mount();
  await page.getByRole("textbox", { name: "Default clone folder" }).fill("");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await vi.waitFor(() => expect(fixture.toasts).toHaveLength(1));
  expect(fixture.toasts[0]).toMatchObject({
    type: "error",
    title: "Failed to save fleet settings",
    description: "Expected string",
  });
  expect(fixture.toasts.some((toast) => toast.title === "Fleet settings saved")).toBe(false);
});

it("keeps clone folder controls disabled and empty when status loading fails", async () => {
  reset(hostRoute);
  fixture.failStatus = true;
  await using _screen = await mount();
  const input = page.getByRole("textbox", { name: "Default clone folder" });
  const saveButton = page.getByRole("button", { name: "Save changes", exact: true });
  await expect.element(input).toBeDisabled();
  await expect.element(input).toHaveValue("");
  await expect.element(saveButton).toBeDisabled();
});
