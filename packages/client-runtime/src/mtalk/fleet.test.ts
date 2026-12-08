import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  fleetHitState,
  fleetSearchRoute,
  fleetSearchKey,
  fleetSearchRequests,
  mergeFleetMatches,
  searchHostWriter,
  showFleetSearchSection,
  summarizeFleetSearch,
} from "./fleet.ts";

const laptop = EnvironmentId.make("laptop");
const host = EnvironmentId.make("host");
const other = EnvironmentId.make("other");
const choice = (environmentId: EnvironmentId | null, savedAt = "2026-12-08T00:00:00.000Z") => ({
  version: 1 as const,
  environmentId,
  label: environmentId === null ? null : `${environmentId} Mac`,
  savedAt,
});
const mac = (phase: string, mtalkSearchHost?: unknown) => ({
  connection: { phase },
  serverConfig: mtalkSearchHost === undefined ? {} : { mtalkSearchHost },
});

describe("fleet search routing", () => {
  it("asks the search host when this device is connected to it", () => {
    const route = fleetSearchRoute(
      new Map([
        [laptop, mac("connected", choice(host))],
        [host, mac("connected", choice(host))],
      ]),
      laptop,
    );
    expect(route).toMatchObject({ environmentId: host, hostStatus: "connected" });
    expect(route.host?.label).toBe("host Mac");
  });

  it("falls back to the device's own Mac and says the host is offline", () => {
    for (const phase of ["disconnected", "connecting", "error"]) {
      expect(
        fleetSearchRoute(
          new Map([
            [laptop, mac("connected", choice(host))],
            [host, mac(phase)],
          ]),
          laptop,
        ),
      ).toMatchObject({ environmentId: laptop, hostStatus: "offline" });
    }
    // A host this device was never paired with is offline from here too.
    expect(fleetSearchRoute(new Map([[laptop, mac("connected", choice(host))]]), laptop)).toEqual(
      expect.objectContaining({ environmentId: laptop, hostStatus: "offline" }),
    );
  });

  it("uses the newest choice any Mac reports, and none when it was cleared", () => {
    const presentations = new Map([
      [laptop, mac("connected", choice(other, "2026-12-08T00:00:00.000Z"))],
      [host, mac("connected", choice(host, "2026-12-08T00:05:00.000Z"))],
      [other, mac("connected")],
    ]);
    expect(fleetSearchRoute(presentations, laptop).environmentId).toBe(host);
    presentations.set(other, mac("connected", choice(null, "2026-12-08T00:10:00.000Z")));
    expect(fleetSearchRoute(presentations, laptop)).toEqual({
      environmentId: laptop,
      host: null,
      hostStatus: "none",
    });
  });

  it("falls back to any connected Mac when the primary is not connected", () => {
    expect(
      fleetSearchRoute(
        new Map([
          [laptop, mac("disconnected")],
          [other, mac("connected")],
        ]),
        laptop,
      ).environmentId,
    ).toBe(other);
    expect(fleetSearchRoute(new Map(), null).environmentId).toBeNull();
  });

  it("opens hits on connected Macs and tells asleep from unpaired ones", () => {
    const presentations = new Map([
      [laptop, mac("connected")],
      [other, mac("disconnected")],
    ]);
    expect(fleetHitState({ environmentId: laptop, reachable: false }, presentations)).toBe("open");
    expect(fleetHitState({ environmentId: other, reachable: false }, presentations)).toBe("asleep");
    expect(fleetHitState({ environmentId: other, reachable: true }, presentations)).toBe(
      "unconnected",
    );
    expect(fleetHitState({ environmentId: host, reachable: true }, presentations)).toBe(
      "unconnected",
    );
  });

  it("says a paired Mac is reconnecting rather than asleep or unpaired", () => {
    for (const phase of ["connecting", "reconnecting"]) {
      const presentations = new Map([[other, mac(phase)]]);
      expect(fleetHitState({ environmentId: other, reachable: false }, presentations)).toBe(
        "reconnecting",
      );
      expect(fleetHitState({ environmentId: other, reachable: true }, presentations)).toBe(
        "reconnecting",
      );
    }
  });
});

describe("search host writer", () => {
  const writable = (phase: string, mtalkSearchHost?: unknown) => ({
    connection: { phase },
    serverConfig: {
      mtalkUsageHostWritable: true,
      ...(mtalkSearchHost === undefined ? {} : { mtalkSearchHost }),
    },
  });

  it("skips Macs from before the search host, which do not know its RPC", () => {
    const presentations = new Map([
      [laptop, writable("connected")],
      [host, writable("connected", null)],
    ]);
    expect(searchHostWriter(presentations, () => true, laptop)).toBe(host);
    expect(searchHostWriter(new Map([[laptop, writable("connected")]]), () => true)).toBeNull();
    expect(searchHostWriter(presentations, (id) => id !== host)).toBeNull();
  });
});

describe("fleet search sources and merging", () => {
  const hit = (environmentId: EnvironmentId, threadId: string, source = "title") => ({
    environmentId,
    machineLabel: `${environmentId} Mac`,
    threadId: threadId as never,
    projectId: "project" as never,
    projectTitle: "Project",
    repository: null,
    title: threadId,
    branch: null,
    source: source as "title" | "tool",
    snippet: "",
    archived: false,
    settled: false,
    reachable: true,
    lastSyncedAt: null,
    updatedAt: "2026-12-08T00:00:00.000Z",
    messageCreatedAt: null,
  });

  const connected = { environmentId: host, host: choice(host), hostStatus: "connected" as const };
  const offline = { environmentId: laptop, host: choice(host), hostStatus: "offline" as const };
  const result = (
    matches: ReadonlyArray<ReturnType<typeof hit>>,
    extra: { mirrorReachAt?: string | null; searchHost?: { reachable: boolean } } = {},
  ) => ({
    matches,
    indexUpdatedAt: "2026-12-08T00:00:00.000Z",
    ...(extra.mirrorReachAt !== undefined ? { mirrorReachAt: extra.mirrorReachAt } : {}),
    ...(extra.searchHost
      ? {
          searchHost: {
            environmentId: host,
            label: "host Mac",
            reachable: extra.searchHost.reachable,
            error: extra.searchHost.reachable ? null : "away",
          },
        }
      : {}),
  });

  it("asks the connected host for the fleet and this device's Mac only for its own rows", () => {
    expect(fleetSearchRequests(connected, laptop)).toEqual([
      { environmentId: host, scope: null },
      { environmentId: laptop, scope: laptop },
    ]);
    expect(fleetSearchRequests(connected, host)).toEqual([{ environmentId: host, scope: null }]);
    expect(fleetSearchRequests(offline, laptop)).toEqual([{ environmentId: laptop, scope: null }]);
    expect(
      fleetSearchRequests({ environmentId: null, host: null, hostStatus: "none" }, laptop),
    ).toEqual([]);
  });

  it("asks only the Mac holding a filtered Mac's rows", () => {
    expect(fleetSearchRequests(connected, laptop, other)).toEqual([
      { environmentId: host, scope: other },
    ]);
    expect(fleetSearchRequests(connected, laptop, laptop)).toEqual([
      { environmentId: laptop, scope: laptop },
    ]);
    expect(fleetSearchRequests(offline, laptop, other)).toEqual([
      { environmentId: laptop, scope: other },
    ]);
  });

  it("keys a search by every request and the query", () => {
    const all = fleetSearchKey(fleetSearchRequests(connected, laptop), "deploy");
    expect(fleetSearchKey(fleetSearchRequests(connected, laptop), "deploy")).toBe(all);
    expect(fleetSearchKey(fleetSearchRequests(connected, laptop, other), "deploy")).not.toBe(all);
    expect(fleetSearchKey(fleetSearchRequests(offline, laptop), "deploy")).not.toBe(all);
    expect(fleetSearchKey(fleetSearchRequests(connected, laptop), "deploys")).not.toBe(all);
  });

  it("only says the host is offline when it did not answer", () => {
    const requests = fleetSearchRequests(connected, laptop);
    // Connected directly, the host answered: a stale relay report from this Mac is ignored.
    expect(
      summarizeFleetSearch(connected, requests, [
        result([hit(other, "a")]),
        result([], { searchHost: { reachable: false } }),
      ]).hostOffline,
    ).toBe(false);
    expect(
      summarizeFleetSearch(connected, requests, [null, result([hit(laptop, "b")])]),
    ).toMatchObject({ hostOffline: true, hostLabel: "host Mac" });
    const viaLaptop = fleetSearchRequests(offline, laptop);
    expect(
      summarizeFleetSearch(offline, viaLaptop, [result([], { searchHost: { reachable: true } })])
        .hostOffline,
    ).toBe(false);
    expect(
      summarizeFleetSearch(offline, viaLaptop, [result([], { searchHost: { reachable: false } })])
        .hostOffline,
    ).toBe(true);
    expect(summarizeFleetSearch(offline, viaLaptop, [null]).hostOffline).toBe(true);
    // When filtered strictly to the connected local Mac, an offline host is not queried.
    expect(
      summarizeFleetSearch(offline, fleetSearchRequests(offline, laptop, laptop), [
        result([], { searchHost: { reachable: false } }),
      ]).hostOffline,
    ).toBe(false);
  });

  it("reports the latest mirror reach and keeps showing it with no hits", () => {
    const summary = summarizeFleetSearch(connected, fleetSearchRequests(connected, laptop), [
      result([], { mirrorReachAt: "2026-11-01T00:00:00.000Z" }),
      result([], { mirrorReachAt: null }),
    ]);
    expect(summary).toMatchObject({ matches: [], mirrorReachAt: "2026-11-01T00:00:00.000Z" });
    expect(showFleetSearchSection({ query: "deploy", hitCount: 0, ...summary })).toBe(true);
    expect(showFleetSearchSection({ query: "d", hitCount: 0, ...summary })).toBe(false);
    expect(
      showFleetSearchSection({
        query: "deploy",
        hitCount: 0,
        hostOffline: false,
        mirrorReachAt: null,
      }),
    ).toBe(false);
  });

  it("keeps this Mac's tool calls the host's capped mirror evicted, without duplicates", () => {
    const merged = mergeFleetMatches(
      [hit(other, "shared"), hit(laptop, "recent")],
      [hit(laptop, "recent"), hit(laptop, "old-command", "tool"), hit(laptop, "recent", "tool")],
    );
    expect(merged.map((match) => `${match.threadId}:${match.source}`)).toEqual([
      "shared:title",
      "recent:title",
      "old-command:tool",
      "recent:tool",
    ]);
  });
});
