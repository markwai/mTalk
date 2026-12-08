import { Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEnvironmentsWithScope } from "../../state/session";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironment } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
const noPermission = Atom.make(false);
export function useWorkstreamAvailability(environmentId: EnvironmentId | null) {
  const environment = useEnvironment(environmentId);
  const permitted = useAtomValue(
    environmentId
      ? orchestrationEnvironment.v2.dispatchCommand.permissionAtom(environmentId)
      : noPermission,
  );
  const gt = useGT();
  const connected = environment?.connection.phase === "connected";
  return {
    canOperate: connected && permitted,
    label: environment?.label ?? gt`Unknown machine`,
    reason: !connected
      ? gt`This machine is offline.`
      : !permitted
        ? gt`This connection cannot change threads.`
        : null,
  };
}

export function useWorkstreamWriteAccess() {
  const ids = useConnectedEnvironmentIds();
  const permitted = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  return permitted.size > 0;
}
