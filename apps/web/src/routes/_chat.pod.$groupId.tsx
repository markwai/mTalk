import { createFileRoute } from "@tanstack/react-router";

import { PodOrchestratorDraft } from "../mtalk/pods/PodOrchestratorDraft";

function PodRouteView() {
  const { groupId } = Route.useParams();
  return <PodOrchestratorDraft groupId={groupId} />;
}

export const Route = createFileRoute("/_chat/pod/$groupId")({
  component: PodRouteView,
});
