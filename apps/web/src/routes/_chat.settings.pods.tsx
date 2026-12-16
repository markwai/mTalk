import { createFileRoute } from "@tanstack/react-router";

import { PodsSettingsPanel } from "../mtalk/pods/PodsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/pods")({
  component: PodsSettingsPanel,
});
