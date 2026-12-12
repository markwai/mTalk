import type { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { UsagePage } from "../components/usage/UsagePage";
import type { UsageMetric } from "../components/usage/usageShortcuts";

interface UsageRouteSearch {
  readonly view?: UsageMetric | undefined;
  readonly environmentId?: EnvironmentId | undefined;
}

function validateUsageSearch(raw: Record<string, unknown>): UsageRouteSearch {
  const view =
    raw.view === "cost" || raw.view === "tokens" || raw.view === "limits" ? raw.view : undefined;
  const environmentId =
    typeof raw.environmentId === "string" && raw.environmentId.trim().length > 0
      ? (raw.environmentId.trim() as EnvironmentId)
      : undefined;
  return {
    ...(view ? { view } : {}),
    ...(environmentId ? { environmentId } : {}),
  };
}

function UsageRouteComponent() {
  const search = Route.useSearch();
  return <UsagePage initialView={search.view} initialEnvironmentId={search.environmentId} />;
}

export const Route = createFileRoute("/_chat/usage")({
  validateSearch: validateUsageSearch,
  component: UsageRouteComponent,
});
