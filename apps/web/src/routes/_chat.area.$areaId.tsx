import { createFileRoute } from "@tanstack/react-router";

import { PodAreaHome } from "../velo/pods/PodAreaHome";

function AreaRouteView() {
  const { areaId } = Route.useParams();
  return <PodAreaHome areaId={areaId} />;
}

export const Route = createFileRoute("/_chat/area/$areaId")({
  component: AreaRouteView,
});
