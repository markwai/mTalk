import { isClientHostEnvironment, createClientHostEnvironmentAtoms } from "./clientHostEnvironment";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  SshConnectionTarget,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { resolveProjectEnvironmentLocation } from "../components/CommandPaletteLookups";
import { environmentTransportLabel } from "../components/settings/EnvironmentRow";
import { mSource as m } from "gt-react";
import type { EnvironmentPresentation } from "./environments";
import { createLocalEnvironmentIdAtom } from "./primaryEnvironment";

const PRIMARY = EnvironmentId.make("primary");
const SERVICE = EnvironmentId.make("service");
const REMOTE = EnvironmentId.make("remote");

function localEnvironmentId(input: {
  primary: EnvironmentId | null;
  host: string | null;
  catalog: ReadonlyArray<EnvironmentId>;
}) {
  const atom = createLocalEnvironmentIdAtom({
    primaryEnvironmentIdAtom: Atom.make(input.primary),
    hostEnvironmentIdAtom: Atom.make(input.host),
    catalogValueAtom: Atom.make({ entries: new Map(input.catalog.map((id) => [id, null])) }),
  });
  return AtomRegistry.make().get(atom);
}

describe("localEnvironmentIdAtom", () => {
  it("uses the connected background service sharing the app's T3 home when there is no primary", () => {
    expect(localEnvironmentId({ primary: null, host: "service", catalog: [REMOTE, SERVICE] })).toBe(
      SERVICE,
    );
  });
});

it("recognizes the desktop host service and direct browser loopback, excluding remote primaries", () => {
  const target = (httpBaseUrl: string) =>
    new PrimaryConnectionTarget({
      environmentId: PRIMARY,
      label: "Local",
      httpBaseUrl,
      wsBaseUrl: "ws://localhost/ws",
    });
  expect(isClientHostEnvironment(SERVICE, "service", null, true)).toBe(true);
  expect(isClientHostEnvironment(REMOTE, "service", target("https://remote.example"), false)).toBe(
    false,
  );
  expect(isClientHostEnvironment(PRIMARY, null, target("http://localhost:3000"), false)).toBe(true);
  expect(isClientHostEnvironment(PRIMARY, null, target("http://127.0.0.1:3000"), false)).toBe(true);
  expect(isClientHostEnvironment(PRIMARY, null, target("https://remote.example"), true)).toBe(true);
  expect(isClientHostEnvironment(REMOTE, null, null, true)).toBe(false);
  for (const target of [
    new SshConnectionTarget({ environmentId: REMOTE, label: "SSH", connectionId: "ssh-1" }),
    new RelayConnectionTarget({ environmentId: REMOTE, label: "Relay" }),
    new BearerConnectionTarget({
      environmentId: REMOTE,
      label: "Forwarded",
      connectionId: "bearer-1",
    }),
  ]) {
    expect(isClientHostEnvironment(REMOTE, "service", target, true)).toBe(false);
    expect(isClientHostEnvironment(REMOTE, null, target, false)).toBe(false);
  }
});

describe("showClientHostHereBadgeAtom", () => {
  const loopbackPrimary = new PrimaryConnectionTarget({
    environmentId: PRIMARY,
    label: "MacBook Pro",
    httpBaseUrl: "http://localhost:4773",
    wsBaseUrl: "ws://localhost:4773/ws",
  });
  const remotePrimary = new PrimaryConnectionTarget({
    environmentId: PRIMARY,
    label: "Remote Mac",
    httpBaseUrl: "https://remote.tailnet.ts.net",
    wsBaseUrl: "wss://remote.tailnet.ts.net/ws",
  });
  const bearerRemote = new BearerConnectionTarget({
    environmentId: REMOTE,
    label: "M2 MacBook Pro",
    connectionId: "bearer-m2",
  });

  it("hides when only one environment exists and shows on the client host when 2+ exist", () => {
    const single = createClientHostEnvironmentAtoms({
      catalogValueAtom: Atom.make({
        entries: new Map([[PRIMARY, { target: loopbackPrimary }]]),
      }),
      hostEnvironmentIdAtom: Atom.make<string | null>(null),
      isDesktopRenderer: () => false,
    });
    const singleRegistry = AtomRegistry.make();
    expect(singleRegistry.get(single.clientHostEnvironmentAtom(PRIMARY))).toBe(true);
    expect(singleRegistry.get(single.showClientHostHereBadgeAtom(PRIMARY))).toBe(false);

    const multi = createClientHostEnvironmentAtoms({
      catalogValueAtom: Atom.make({
        entries: new Map<
          EnvironmentId,
          { readonly target: PrimaryConnectionTarget | BearerConnectionTarget }
        >([
          [PRIMARY, { target: loopbackPrimary }],
          [REMOTE, { target: bearerRemote }],
        ]),
      }),
      hostEnvironmentIdAtom: Atom.make<string | null>(null),
      isDesktopRenderer: () => false,
    });
    const multiRegistry = AtomRegistry.make();
    expect(multiRegistry.get(multi.showClientHostHereBadgeAtom(PRIMARY))).toBe(true);
    expect(multiRegistry.get(multi.showClientHostHereBadgeAtom(REMOTE))).toBe(false);
  });

  it("does not show on a remote web primary and does match desktop hostEnvironmentId", () => {
    const remoteWeb = createClientHostEnvironmentAtoms({
      catalogValueAtom: Atom.make({
        entries: new Map<
          EnvironmentId,
          { readonly target: PrimaryConnectionTarget | BearerConnectionTarget }
        >([
          [PRIMARY, { target: remotePrimary }],
          [REMOTE, { target: bearerRemote }],
        ]),
      }),
      hostEnvironmentIdAtom: Atom.make<string | null>(null),
      isDesktopRenderer: () => false,
    });
    const remoteRegistry = AtomRegistry.make();
    expect(remoteRegistry.get(remoteWeb.showClientHostHereBadgeAtom(PRIMARY))).toBe(false);
    expect(remoteRegistry.get(remoteWeb.showClientHostHereBadgeAtom(REMOTE))).toBe(false);

    const desktopService = createClientHostEnvironmentAtoms({
      catalogValueAtom: Atom.make({
        entries: new Map<EnvironmentId, { readonly target: BearerConnectionTarget }>([
          [
            SERVICE,
            {
              target: new BearerConnectionTarget({
                environmentId: SERVICE,
                label: "MacBook Pro",
                connectionId: "bearer-self",
              }),
            },
          ],
          [REMOTE, { target: bearerRemote }],
        ]),
      }),
      hostEnvironmentIdAtom: Atom.make<string | null>(SERVICE),
      isDesktopRenderer: () => true,
    });
    const desktopRegistry = AtomRegistry.make();
    expect(desktopRegistry.get(desktopService.showClientHostHereBadgeAtom(SERVICE))).toBe(true);
    expect(desktopRegistry.get(desktopService.showClientHostHereBadgeAtom(REMOTE))).toBe(false);
  });

  it("formats transport and palette locations from isClientHost rather than PrimaryConnectionTarget", () => {
    const remotePresentation = {
      environmentId: PRIMARY,
      label: "Remote Mac",
      displayUrl: "https://remote.tailnet.ts.net",
      relayManaged: false,
      pinned: false,
      entry: {
        target: remotePrimary,
        profile: Option.none(),
        enabled: true,
        pinned: false,
      },
      connection: { phase: "connected", error: null, traceId: null },
      serverConfig: null,
      refusedRouteIds: [],
    } as unknown as EnvironmentPresentation;

    expect(environmentTransportLabel(remotePresentation, null, m, false)).toBe(
      "https://remote.tailnet.ts.net",
    );
    expect(environmentTransportLabel(remotePresentation, null, m, true)).toBe("This machine");

    expect(
      resolveProjectEnvironmentLocation({
        environmentId: PRIMARY,
        label: "Remote Mac",
        isClientHost: false,
        isDesktopLocal: false,
        hasMultipleEnvironments: true,
        machine: "laptop",
        localLabel: "Local",
        localTaggedLabel: "Remote Mac (Local)",
      }),
    ).toMatchObject({ kind: "remote", label: "Remote Mac", isClientHost: false });

    expect(
      resolveProjectEnvironmentLocation({
        environmentId: PRIMARY,
        label: "MacBook Pro",
        isClientHost: true,
        isDesktopLocal: false,
        hasMultipleEnvironments: true,
        machine: "laptop",
        localLabel: "Local",
        localTaggedLabel: "MacBook Pro (Local)",
      }),
    ).toMatchObject({ kind: "local", label: "MacBook Pro", isClientHost: true });

    expect(
      resolveProjectEnvironmentLocation({
        environmentId: PRIMARY,
        label: "MacBook Pro",
        isClientHost: true,
        isDesktopLocal: false,
        hasMultipleEnvironments: false,
        machine: "laptop",
        localLabel: "Local",
        localTaggedLabel: "MacBook Pro (Local)",
      }),
    ).toMatchObject({ kind: "local", label: "Local", isClientHost: true });
  });
});
