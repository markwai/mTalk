import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { fleetHitState, fleetSearchRoute } from "./fleet.ts";

const laptop = EnvironmentId.make("laptop");
const host = EnvironmentId.make("host");
const other = EnvironmentId.make("other");
const choice = (environmentId: EnvironmentId | null, savedAt = "2026-12-08T00:00:00.000Z") => ({
  version: 1,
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
});
