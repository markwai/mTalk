import {
  DEFAULT_SERVER_SETTINGS,
  AuthSettingsWriteScope,
  EnvironmentId,
  type AuthSessionState,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { createCodexFleetAtoms, refreshHubs } from "./codexFleet.ts";
import { minuteTick } from "../../clock.ts";
import { createUsageAccountOrderAtom } from "./atoms.ts";

it("reads and writes the chosen host, requiring connectivity, capability and settings scope", () => {
  const host = EnvironmentId.make("z-host");
  const fallback = EnvironmentId.make("b-enabled");
  const disabled = EnvironmentId.make("a-disabled");
  const choice = {
    version: 1,
    environmentId: host,
    label: "Host",
    savedAt: "2026-12-08T12:00:00Z",
  };
  const mac = (enabled: boolean, phase = "connected", capability = true, chosen = true) => ({
    entry: { enabled },
    connection: { phase },
    serverConfig: {
      mtalkUsageHost: chosen ? choice : undefined,
      environment: { capabilities: { usageAccountOrder: capability } },
    },
  });
  const presentations = Atom.make(
    new Map([
      [disabled, mac(false)],
      [fallback, mac(true)],
      [host, mac(true)],
    ]),
  );
  const settings = Atom.family((id: EnvironmentId) =>
    Atom.make<ServerSettings | null>({
      ...DEFAULT_SERVER_SETTINGS,
      usageAccountOrder: [{ provider: "codex", match: "exact", value: id }],
    }),
  );
  const grant = (allowed: boolean): AuthSessionState => ({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes: allowed ? [AuthSettingsWriteScope] : [],
    permissions: allowed ? [AuthSettingsWriteScope] : [],
  });
  const session = Atom.family((_id: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(AsyncResult.success(grant(true))),
  );
  const order = createUsageAccountOrderAtom({ presentations, settings, session });
  const registry = AtomRegistry.make();
  const unmount = registry.mount(order);
  try {
    expect(registry.get(order)).toMatchObject({
      environmentId: host,
      canEdit: true,
      hasUsageHost: true,
      order: [{ value: host }],
    });
    registry.set(settings(host), { ...DEFAULT_SERVER_SETTINGS, usageAccountOrder: [] });
    expect(registry.get(order).order).toEqual([]);
    for (const unavailable of [
      mac(true, "disconnected"),
      mac(true, "connected", false),
      mac(false),
    ]) {
      registry.set(
        presentations,
        new Map([
          [fallback, mac(true)],
          [host, unavailable],
        ]),
      );
      expect(registry.get(order)).toMatchObject({ environmentId: host, canEdit: false });
    }
    registry.set(presentations, new Map([[host, mac(true)]]));
    registry.set(session(host), AsyncResult.success(grant(false)));
    expect(registry.get(order).canEdit).toBe(false);
    registry.set(
      presentations,
      new Map([
        [disabled, mac(false, "connected", true, false)],
        [fallback, mac(true, "connected", true, false)],
      ]),
    );
    expect(registry.get(order)).toMatchObject({
      environmentId: fallback,
      canEdit: true,
      hasUsageHost: false,
      order: [{ value: fallback }],
    });
    registry.set(
      presentations,
      new Map([
        [fallback, mac(true, "connected", true, false)],
        [host, mac(true, "connected", true, false)],
      ]),
    );
    expect(registry.get(order).canEdit).toBe(false);
    registry.set(presentations, new Map([[disabled, mac(false, "connected", true, false)]]));
    expect(registry.get(order)).toMatchObject({ environmentId: null, canEdit: false, order: [] });
  } finally {
    unmount();
    registry.dispose();
  }
});

it("refreshes a mounted fleet view without resubscribing during clock delivery", () => {
  const tick = vi.spyOn(minuteTick, "subscribe");
  const registry = AtomRegistry.make();
  try {
    const onRefresh = vi.fn();
    registry.subscribe(refreshHubs, onRefresh);
    expect(tick).toHaveBeenCalledTimes(1);
    tick.mock.calls[0]![0]();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledTimes(1);
  } finally {
    registry.dispose();
    tick.mockRestore();
  }
});

it("keeps readings during refresh but never reuses them for a different hub URL", () => {
  const environmentId = EnvironmentId.make("cedar");
  const machines = [{ environmentId, label: "Cedar" }];
  const presentations = (url: string) =>
    new Map([
      [
        environmentId,
        {
          connection: { phase: "connected" },
          serverConfig: {
            mtalkHubAccounts: true,
            mtalkCodexFleetAccounts: true,
            settings: { usageLimitSources: { local: { kind: "cliproxy", enabled: true, url } } },
          },
        },
      ],
    ]);
  const envs = Atom.make(presentations("https://hub.test/home"));
  const permissionAtom = () => Atom.make(true);
  const read = vi
    .fn()
    .mockReturnValueOnce(
      Effect.succeed({
        hubRevision: "home",
        accounts: [],
      }),
    )
    .mockReturnValue(Effect.never);
  const commands = {
    codexFleetGet: { permissionAtom, run: () => Effect.succeed({ machines, accounts: [] }) },
    accountCommand: { permissionAtom },
    accounts: { run: read },
    hubChanges: Atom.family(() => Atom.make(0)),
  };
  type Inputs = Parameters<typeof createCodexFleetAtoms>;
  const view = createCodexFleetAtoms(
    commands as unknown as Inputs[0],
    envs as unknown as Inputs[1],
  )(environmentId);
  const registry = AtomRegistry.make();
  try {
    registry.mount(view);
    expect(registry.get(view).origin[0]?.snapshot?.hubRevision).toBe("home");
    registry.refresh(view);
    expect(read).toHaveBeenCalledTimes(2);
    expect(registry.get(view).origin[0]).toMatchObject({
      loading: false,
      snapshot: { hubRevision: "home" },
    });
    registry.set(envs, presentations("https://hub.test/work"));
    expect(registry.get(view).origin[0]).toMatchObject({ loading: true, snapshot: null });
  } finally {
    registry.dispose();
  }
});
