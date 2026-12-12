import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  ProviderDriverKind,
  isManagedDriverAllowed,
} from "@t3tools/contracts";
import { codexFleetPanelsAtom } from "../../mtalk/usage/state";
import { useEnvironmentsWithScope } from "../../state/session";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

export function useProviderAccountEnvironments(enabled: boolean) {
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const permittedEnvironments = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  const fleetPanels = useAtomValue(
    codexFleetPanelsAtom(
      (enabled ? selectedTargets : [])
        .filter(
          ({ environmentId, serverConfig }) =>
            permittedEnvironments.has(environmentId) &&
            serverConfig.mtalkCodexFleetAccounts &&
            isManagedDriverAllowed(serverConfig.managedPolicy, ProviderDriverKind.make("codex")),
        )
        .map(({ environmentId }) => environmentId),
    ),
  );
  return { selectedTargets, permittedEnvironments, fleetPanels };
}
