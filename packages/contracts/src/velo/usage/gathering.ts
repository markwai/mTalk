import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { EnvironmentId, IsoDateTime } from "../../baseSchemas.ts";
import { ServerProvider } from "../../server.ts";
import { UsageLimitSourceSnapshots } from "../../providerUsageLimits.ts";

export const VELO_FLEET_USAGE_ROUTE = "/api/velo/fleet/usage" as const;

// Keep model catalogs, runtime paths and workspace state off the fleet wire.
export const FleetUsageProvider = ServerProvider.mapFields(
  Struct.pick([
    "instanceId",
    "driver",
    "displayName",
    "accentColor",
    "enabled",
    "installed",
    "auth",
    "usageLimits",
    "availability",
    "checkedAt",
    "status",
  ]),
);
export const FleetUsageReading = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  readAt: IsoDateTime,
  sources: UsageLimitSourceSnapshots,
  providers: Schema.Array(FleetUsageProvider),
});
export type FleetUsageReading = typeof FleetUsageReading.Type;
export const FleetUsageMachine = Schema.Struct({
  ...FleetUsageReading.fields,
  lastReachedAt: Schema.NullOr(IsoDateTime),
  unreachableSince: Schema.NullOr(IsoDateTime),
});
export type FleetUsageMachine = typeof FleetUsageMachine.Type;
export const FleetUsageSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  gatheredAt: Schema.NullOr(IsoDateTime),
  machines: Schema.Array(FleetUsageMachine),
});
export type FleetUsageSnapshot = typeof FleetUsageSnapshot.Type;
export const decodeFleetUsageSnapshot = Schema.decodeUnknownOption(FleetUsageSnapshot);
