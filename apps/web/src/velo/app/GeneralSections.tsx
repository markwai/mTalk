import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { isConnectedWithConfig } from "../../components/settings/scopedSettings";
import { useEnvironments } from "../../state/environments";
import { VeloRecentChanges } from "./RecentChanges";

/** Your Velo App's sections in Settings → General, for the machine these settings belong to. */
export function VeloAppGeneralSections() {
  const { environment } = useSettingsScope();
  const connected = useEnvironments().environments.filter(isConnectedWithConfig).length;
  if (environment === null) return null;
  // Name the machine once there is more than one, so Undo and Approve say where they act.
  const machineLabel = connected > 1 ? environment.label : null;
  return (
    <VeloRecentChanges
      key={`changes:${environment.environmentId}`}
      environmentId={environment.environmentId}
      machineLabel={machineLabel}
    />
  );
}
