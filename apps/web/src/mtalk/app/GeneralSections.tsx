import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { MtalkBigQueryHistory } from "./BigQueryHistory";
import { MtalkRecentChanges } from "./RecentChanges";

/** Your mTalk App's sections in Settings → General, for the machine these settings belong to. */
export function MtalkAppGeneralSections() {
  const { environment } = useSettingsScope();
  if (environment === null) return null;
  return (
    <>
      <MtalkRecentChanges environmentId={environment.environmentId} />
      <MtalkBigQueryHistory environmentId={environment.environmentId} />
    </>
  );
}
