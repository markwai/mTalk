import { createFileRoute } from "@tanstack/react-router";

import { PodsSettingsPanel } from "../velo/pods/PodsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/pods")({
  component: PodsSettingsPanel,
});
