import { useAtomValue } from "@effect/atom-react";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { AuthAccessWriteScope } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { useEffect } from "react";

import { useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentSessionStatesAtom, sessionHasScope } from "~/state/session";
import { mtalkAppChecksAtom, mtalkAppUpdatePoller } from "./appUpdateRuntime";
import { collectMtalkAppUpdates } from "./updateEverything.logic";
import { runMtalkUpdateEverything } from "./updateEverythingRun";

export function useMtalkAppUpdates(enabled: boolean, lookUpNewest: boolean) {
  const { environments } = useEnvironments();
  const localId = useAtomValue(localEnvironmentIdAtom);
  const checks = useAtomValue(mtalkAppChecksAtom);
  const resolve = useMessages();
  const sessionStates = useAtomValue(
    environmentSessionStatesAtom(environmentIdsKey(environments.map((env) => env.environmentId))),
  );
  const checkIds = environments
    .filter(
      (env) =>
        env.connection.phase === "connected" &&
        env.serverConfig?.environment.platform.os === "darwin",
    )
    .map((env) => env.environmentId);
  const connectedKey = environmentIdsKey(checkIds);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns one reference to the page-wide RPC polling timer for this mounted consumer
  useEffect(() => (enabled ? mtalkAppUpdatePoller.retain() : undefined), [enabled]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the shared RPC poller's connected-Mac set, without cancelling checks already in flight
  useEffect(() => {
    if (enabled)
      mtalkAppUpdatePoller.setConnected(
        connectedKey === "" ? [] : (connectedKey.split("\n") as typeof checkIds),
      );
  }, [enabled, connectedKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the confirm dialog requests one fresh check on each opening
  useEffect(() => {
    if (enabled && lookUpNewest) void mtalkAppUpdatePoller.refresh();
  }, [enabled, lookUpNewest]);

  const plan = collectMtalkAppUpdates(
    environments.flatMap((env, index) =>
      env.serverConfig?.environment.platform.os === "darwin"
        ? [
            {
              environmentId: env.environmentId,
              label: env.label,
              connected: env.connection.phase === "connected",
              permission: sessionHasScope(sessionStates[index]!, AuthAccessWriteScope)
                ? ("allowed" as const)
                : sessionDeniesScope(sessionStates[index]!, AuthAccessWriteScope)
                  ? ("denied" as const)
                  : ("pending" as const),
              local: env.environmentId === localId,
              check: checks.get(env.environmentId) ?? null,
            },
          ]
        : [],
    ),
    resolve,
  );
  return { ...plan, run: runMtalkUpdateEverything.bind(null, plan.targets) };
}
