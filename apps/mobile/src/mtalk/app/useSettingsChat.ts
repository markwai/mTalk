import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { uuidv4 } from "../../lib/uuid";

import { useSelectWorkspaceDetail } from "../../features/layout/workspace/useSelectWorkspaceDetail";

/** Opens the new-task screen on one machine's Your mTalk App. */
export function useStartSettingsChat() {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  return (project: Pick<EnvironmentProject, "environmentId" | "id">) =>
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
