import { RegistryContext } from "@effect/atom-react";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type ConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { deriveMachineLoad, type MachineLoad } from "@t3tools/client-runtime/mtalk/fleetMachines";
import { CALM_HOST_PRESSURE, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  setPinnedSpy: vi.fn<(input: { environmentId: EnvironmentId; pinned: boolean }) => void>(),
  catalogEntries: null as null | Atom.Writable<{
    readonly entries: ReadonlyMap<EnvironmentId, { readonly target: ConnectionTarget }>;
  }>,
  machineLoads: null as null | Atom.Writable<ReadonlyMap<EnvironmentId, MachineLoad>>,
}));

vi.mock(import("~/state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    primaryServerKeybindingsAtom: Atom.make([
      {
        command: "thread.pin",
        shortcut: {
          key: "p",
          metaKey: false,
          ctrlKey: false,
          shiftKey: true,
          altKey: true,
          modKey: false,
        },
      },
    ]),
  } as never;
});

vi.mock(import("~/connection/catalog"), async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.catalogEntries = Atom.make<{
    readonly entries: ReadonlyMap<EnvironmentId, { readonly target: ConnectionTarget }>;
  }>({ entries: new Map() });
  return {
    environmentCatalog: {
      setPinned: {},
      catalogValueAtom: mocks.catalogEntries,
    },
  } as never;
});

vi.mock(import("~/mtalk/machines/machineLoadAtom"), async () => {
  const { Atom } = await import("effect/reactivity");
  const { OFFLINE_MACHINE_LOAD } = await import("@t3tools/client-runtime/mtalk/fleetMachines");
  mocks.machineLoads = Atom.make<ReadonlyMap<EnvironmentId, MachineLoad>>(new Map());
  const emptyLoadAtom = Atom.make<MachineLoad>(OFFLINE_MACHINE_LOAD);
  const emptyCountAtom = Atom.make(0);
  const loadById = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(mocks.machineLoads!).get(environmentId) ?? OFFLINE_MACHINE_LOAD),
  );
  const countById = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(loadById(environmentId)).activeThreads),
  );
  return {
    machineLoad: {
      loadAtom: (environmentId: EnvironmentId | null | undefined) =>
        environmentId == null ? emptyLoadAtom : loadById(environmentId),
      activeThreadCountAtom: (environmentId: EnvironmentId | null | undefined) =>
        environmentId == null ? emptyCountAtom : countById(environmentId),
    },
  };
});

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => async (input: { environmentId: EnvironmentId; pinned: boolean }) => {
    mocks.setPinnedSpy(input);
    return { _tag: "Success" as const };
  }) as never,
}));

import "~/index.css";
import { render } from "../../test/render";
import type { EnvironmentOption } from "./BranchToolbar.logic";
import { BranchToolbarEnvironmentSelector } from "./BranchToolbarEnvironmentSelector";

const PRIMARY = EnvironmentId.make("env-primary");
const STUDIO = EnvironmentId.make("env-studio");
const VPS = EnvironmentId.make("env-vps");

function SelectorHarness({
  onEnvironmentChange,
}: {
  onEnvironmentChange: (environmentId: EnvironmentId) => void;
}) {
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set([VPS]));
  mocks.setPinnedSpy.mockImplementation(({ environmentId, pinned }) => {
    setPinnedIds((current) => {
      const next = new Set(current);
      if (pinned) next.add(environmentId);
      else next.delete(environmentId);
      return next;
    });
  });
  const base: readonly EnvironmentOption[] = [
    {
      environmentId: PRIMARY,
      projectId: ProjectId.make("project-primary"),
      label: "This machine",
      machine: "laptop",
      isPrimary: true,
    },
    {
      environmentId: STUDIO,
      projectId: ProjectId.make("project-studio"),
      label: "Studio",
      machine: "desktop",
      isPrimary: false,
    },
    {
      environmentId: VPS,
      projectId: ProjectId.make("project-vps"),
      label: "VPS",
      machine: "server",
      isPrimary: false,
    },
  ];
  const availableEnvironments = base
    .map((env) => ({ ...env, pinned: pinnedIds.has(env.environmentId) }))
    .toSorted((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      if (left.environmentId === PRIMARY) return -1;
      if (right.environmentId === PRIMARY) return 1;
      return left.label.localeCompare(right.label);
    });

  return (
    <BranchToolbarEnvironmentSelector
      size="xs"
      envLocked={false}
      environmentId={PRIMARY}
      availableEnvironments={availableEnvironments}
      onEnvironmentChange={onEnvironmentChange}
    />
  );
}

it("pins from an open selector without selecting or jumping rows, then reorders on reopen", async () => {
  mocks.setPinnedSpy.mockReset();
  const onEnvironmentChange = vi.fn();

  await using screen = await render(
    <SelectorHarness onEnvironmentChange={onEnvironmentChange} />,
    // Router is not used by the standalone selector control.
    { router: false },
  );

  const trigger = screen.getByRole("combobox", { name: /^Run on:/ });
  await trigger.click();

  const optionLabels = () =>
    page
      .getByRole("option")
      .elements()
      .map((element) => element.textContent?.trim());

  await expect.poll(optionLabels).toEqual(["VPS", "This machine", "Studio"]);
  expect(document.querySelectorAll('[data-slot="select-separator"]')).toHaveLength(1);

  const pinStudio = document.querySelector<HTMLButtonElement>('button[title^="Pin Studio"]');
  expect(pinStudio).not.toBeNull();
  await userEvent.click(pinStudio!);

  // Pinning must not select the row, close the popup, or jump rows while the menu stays open.
  expect(onEnvironmentChange).not.toHaveBeenCalled();
  expect(optionLabels()).toEqual(["VPS", "This machine", "Studio"]);

  await userEvent.keyboard("{Escape}");
  await trigger.click();

  await expect.poll(optionLabels).toEqual(["Studio", "VPS", "This machine"]);
  expect(document.querySelectorAll('[data-slot="select-separator"]')).toHaveLength(1);

  // Keyboard users can toggle pin on the highlighted row using the thread.pin shortcut.
  // Base UI focuses the highlighted row a moment after opening; keys sent before that only move focus.
  await expect.element(page.getByRole("option", { name: "This machine" })).toHaveFocus();
  await expect
    .element(page.getByRole("option", { name: "This machine" }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{ArrowUp}");
  await expect
    .element(page.getByRole("option", { name: "VPS" }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{Alt>}{Shift>}p{/Shift}{/Alt}");
  expect(mocks.setPinnedSpy).toHaveBeenLastCalledWith({ environmentId: VPS, pinned: false });
  expect(onEnvironmentChange).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await trigger.click();
  await expect.poll(optionLabels).toEqual(["Studio", "This machine", "VPS"]);
});

it("labels only the client host machine as Here across draft, auto-balance, and held machine-pick states", async () => {
  const loopbackPrimary = new PrimaryConnectionTarget({
    environmentId: PRIMARY,
    label: "Mark's MacBook Pro",
    httpBaseUrl: "http://localhost:4773",
    wsBaseUrl: "ws://localhost:4773/ws",
  });
  const remoteStudio = new BearerConnectionTarget({
    environmentId: STUDIO,
    label: "M2 MacBook Pro",
    connectionId: "bearer-studio",
  });

  const registry = AtomRegistry.make();
  registry.set(mocks.catalogEntries!, {
    entries: new Map<EnvironmentId, { readonly target: ConnectionTarget }>([
      [PRIMARY, { target: loopbackPrimary }],
      [STUDIO, { target: remoteStudio }],
    ]),
  });
  // Seed distinct connected loads up front (with VPS left offline) so held-pick, auto-balance, and offline guards are non-vacuous.
  registry.set(
    mocks.machineLoads!,
    new Map<EnvironmentId, MachineLoad>([
      [
        PRIMARY,
        deriveMachineLoad({
          connected: true,
          activeThreads: 1,
          pressure: undefined,
          supportsHostPressure: true,
        }),
      ],
      [
        STUDIO,
        deriveMachineLoad({
          connected: true,
          activeThreads: 3,
          pressure: { ...CALM_HOST_PRESSURE, cpu: "elevated" },
          supportsHostPressure: true,
        }),
      ],
    ]),
  );

  const environments: readonly EnvironmentOption[] = [
    {
      environmentId: PRIMARY,
      projectId: ProjectId.make("project-primary"),
      label: "Mark's MacBook Pro",
      machine: "laptop",
      isPrimary: true,
    },
    {
      environmentId: STUDIO,
      projectId: ProjectId.make("project-studio"),
      label: "M2 MacBook Pro",
      machine: "laptop",
      isPrimary: false,
    },
    {
      environmentId: VPS,
      projectId: ProjectId.make("project-vps"),
      label: "VPS",
      machine: "server",
      isPrimary: false,
    },
  ];

  // A held remote pick while options are still loading (rows: null) must show the destination's load tone and never mislabel it as Here.
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <BranchToolbarEnvironmentSelector
        size="xs"
        envLocked={true}
        environmentId={PRIMARY}
        availableEnvironments={environments}
        machinePick={{
          picked: STUDIO,
          pickedLabel: "M2 MacBook Pro",
          rows: null,
          error: null,
          onOpenChange: vi.fn(),
          onKeepHere: vi.fn(),
          onPick: vi.fn(),
          retry: vi.fn(),
          cycle: vi.fn(),
        }}
      />
    </RegistryContext.Provider>,
    { router: false },
  );

  const trigger = screen.getByRole("combobox", { name: /^Run on:/ });
  await expect.poll(() => trigger.element().textContent?.trim()).toBe("M2 MacBook Pro");
  expect(
    trigger
      .element()
      .querySelector("[data-machine-load-tone]")
      ?.getAttribute("data-machine-load-tone"),
  ).toBe("busy");

  // Conversely, a held pick back to this machine while rows are null must still label it Here with its own load tone.
  await screen.rerender(
    <RegistryContext.Provider value={registry}>
      <BranchToolbarEnvironmentSelector
        size="xs"
        envLocked={true}
        environmentId={STUDIO}
        availableEnvironments={environments}
        machinePick={{
          picked: PRIMARY,
          pickedLabel: "Mark's MacBook Pro",
          rows: null,
          error: null,
          onOpenChange: vi.fn(),
          onKeepHere: vi.fn(),
          onPick: vi.fn(),
          retry: vi.fn(),
          cycle: vi.fn(),
        }}
      />
    </RegistryContext.Provider>,
  );
  await expect.poll(() => trigger.element().textContent?.trim()).toBe("Mark's MacBook ProHere");
  expect(
    trigger
      .element()
      .querySelector("[data-machine-load-tone]")
      ?.getAttribute("data-machine-load-tone"),
  ).toBe("active");

  // Auto balance must suppress both Here and the load dot even while the fallback environmentId is connected.
  await screen.rerender(
    <RegistryContext.Provider value={registry}>
      <BranchToolbarEnvironmentSelector
        size="xs"
        envLocked={false}
        environmentId={PRIMARY}
        autoEnvironmentLabel="Auto balance"
        availableEnvironments={environments}
        onEnvironmentChange={vi.fn()}
      />
    </RegistryContext.Provider>,
  );
  await expect.poll(() => trigger.element().textContent?.trim()).toBe("Auto balance");
  expect(trigger.element().querySelector("[data-machine-load-tone]")).toBeNull();

  // Connected machines show their load tone, pill summary, and accessible option description; offline machines stay blank.
  await screen.rerender(
    <RegistryContext.Provider value={registry}>
      <BranchToolbarEnvironmentSelector
        size="xs"
        envLocked={false}
        environmentId={PRIMARY}
        availableEnvironments={environments}
        onEnvironmentChange={vi.fn()}
      />
    </RegistryContext.Provider>,
  );
  await expect
    .poll(() =>
      trigger
        .element()
        .querySelector("[data-machine-load-tone]")
        ?.getAttribute("data-machine-load-tone"),
    )
    .toBe("active");

  await trigger.click();
  await expect
    .poll(() =>
      page
        .getByRole("option")
        .elements()
        .map((element) => element.getAttribute("aria-description")),
    )
    .toEqual(["1 running · Calm", "3 running · CPU elevated", null]);
  expect(
    page
      .getByRole("option")
      .elements()
      .map(
        (element) =>
          element
            .querySelector("[data-machine-load-tone]")
            ?.getAttribute("data-machine-load-tone") ?? null,
      ),
  ).toEqual(["active", "busy", null]);
});
