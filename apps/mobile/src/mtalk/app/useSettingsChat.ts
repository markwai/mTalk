import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { uuidv4 } from "../../lib/uuid";

import { useSelectWorkspaceDetail } from "../../features/layout/workspace/useSelectWorkspaceDetail";
import { useEnvironmentScope } from "../../state/session";
import { useSettingsChatProject } from "./settingsChatProject";

/** Opens the new-task screen on Your mTalk App; `null` where no machine offers it. */
export function useStartSettingsChat() {
  const gt = useGT();
  const project = useSettingsChatProject();
  const canStart = useEnvironmentScope(
    project?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const selectDetail = useSelectWorkspaceDetail();
  if (project === null || !canStart) return null;
  return () =>
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          requestId: uuidv4(),
          environmentId: String(project.environmentId),
          projectId: String(project.id),
          title: gt`Settings chat`,
        },
      },
    });
}
