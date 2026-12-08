import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { FleetSidebarResults } from "./FleetSidebarResults";

const fixture = vi.hoisted(() => {
  const hit = (environmentId: string, title: string, source = "tool") => ({
    environmentId,
    machineLabel: `${environmentId} Mac`,
    threadId: `${environmentId}:${title}`,
    projectId: "project",
    projectTitle: "Project",
    repository: null,
    title,
    branch: null,
    source,
    snippet: `${title} snippet`,
    archived: false,
    settled: false,
    reachable: false,
    lastSyncedAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    messageCreatedAt: null,
  });
  return {
    hit,
    route: {} as unknown,
    calls: [] as Array<{ command: string; value: unknown }>,
    answer: (_value: { environmentId: string }): unknown => null,
  };
});

vi.mock(import("./fleetState"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    fleetSearchRouteAtom: Atom.make(() => fixture.route),
    mtalkFleetEnvironment: { searchCommand: "search", statusCommand: "status" },
  } as never;
});
vi.mock(import("../state/presentation"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentPresentations: { presentationsAtom: Atom.make(() => new Map()) } } as never;
});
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
    const run = async (value: unknown) => {
      fixture.calls.push({ command, value });
      const answer = fixture.answer(value as { environmentId: string });
      return answer === null
        ? { _tag: "Failure", cause: new Error("unreachable") }
        : { _tag: "Success", value: answer };
    };
    commands.set(command, run);
    return run;
  }) as never,
}));

const result = (matches: ReadonlyArray<unknown>, extra: Record<string, unknown> = {}) => ({
  matches,
  indexUpdatedAt: "2026-12-08T00:00:00.000Z",
  ...extra,
});
const hostRoute = {
  environmentId: "host",
  host: { version: 1, environmentId: "host", label: "host Mac", savedAt: "" },
  hostStatus: "connected",
};

function reset(route: unknown, answer: (value: { environmentId: string }) => unknown) {
  fixture.calls.length = 0;
  fixture.route = route;
  fixture.answer = answer;
}

const mount = () =>
  render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <FleetSidebarResults query="deploy" shownThreadKeys={new Set()} />
    </RegistryContext.Provider>,
  );

it("asks the connected host for the fleet and this Mac only for its own rows, never for status", async () => {
  reset(hostRoute, ({ environmentId }) =>
    environmentId === "host"
      ? // A relay report from a Mac that is not the host never applies when connected directly.
        result([fixture.hit("asleep", "Asleep deploy")], {
          mirrorReachAt: "2026-11-01T00:00:00.000Z",
        })
      : result([fixture.hit("laptop", "Old deploy")], {
          searchHost: { environmentId: "host", label: "host Mac", reachable: false, error: "x" },
        }),
  );
  await using _screen = await mount();

  await expect.element(page.getByText("Other Macs, tools & archived")).toBeVisible();
  await expect.element(page.getByText("Asleep deploy")).toBeVisible();
  await expect.element(page.getByText("Old deploy")).toBeVisible();
  await expect
    .element(
      page.getByText(
        `Asleep Macs are mirrored back to ${new Date("2026-11-01T00:00:00.000Z").toLocaleDateString()}.`,
      ),
    )
    .toBeVisible();
  expect(page.getByText("is not connected", { exact: false }).query()).toBeNull();
  expect(fixture.calls.map((call) => call.command)).toEqual(["search", "search"]);
  expect(fixture.calls.map((call) => call.value)).toEqual([
    {
      environmentId: "host",
      input: { query: "deploy", limit: 12, includeArchived: true, includeLocal: true },
    },
    {
      environmentId: "laptop",
      input: {
        query: "deploy",
        limit: 12,
        includeArchived: true,
        includeLocal: true,
        environmentId: "laptop",
      },
    },
  ]);
});

it("keeps saying how far back the mirror reaches when nothing matches", async () => {
  reset(hostRoute, ({ environmentId }) =>
    environmentId === "host"
      ? result([], { mirrorReachAt: "2026-11-01T00:00:00.000Z" })
      : result([]),
  );
  await using _screen = await mount();

  await expect
    .element(page.getByText("Asleep Macs are mirrored back to", { exact: false }))
    .toBeVisible();
});

it("says the host is offline when it does not answer, or when this Mac cannot reach it", async () => {
  reset(hostRoute, ({ environmentId }) =>
    environmentId === "host" ? null : result([fixture.hit("laptop", "Old deploy")]),
  );
  const direct = await mount();
  await expect
    .element(page.getByText("Search host host Mac is not connected", { exact: false }))
    .toBeVisible();
  await direct[Symbol.asyncDispose]();

  reset({ ...hostRoute, environmentId: "laptop", hostStatus: "offline" }, () =>
    result([], {
      searchHost: { environmentId: "host", label: "host Mac", reachable: false, error: "away" },
    }),
  );
  await using _relayed = await mount();
  await expect
    .element(page.getByText("Search host host Mac is not connected", { exact: false }))
    .toBeVisible();
  expect(fixture.calls.map((call) => call.value)).toEqual([
    {
      environmentId: "laptop",
      input: { query: "deploy", limit: 12, includeArchived: true, includeLocal: true },
    },
  ]);
});
