import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { findMtalkAppProject } from "@t3tools/client-runtime/mtalk/app";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjects } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";

/** Starts a Settings chat in Your mTalk App on one machine; `null` where that machine has none. */
export function useStartSettingsChat(environmentId: EnvironmentId | null) {
  const project = findMtalkAppProject(useProjects(), environmentId);
  const canStart = useEnvironmentScope(
    project?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const create = useNewThreadHandler();
  if (project === null || !canStart) return null;
  return (prompt?: string) =>
    create(
      scopeProjectRef(project.environmentId, project.id),
      prompt === undefined ? undefined : { prompt },
    );
}
