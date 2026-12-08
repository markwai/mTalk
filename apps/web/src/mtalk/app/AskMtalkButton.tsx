import { T } from "gt-react";
import { MessageSquareIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useStartSettingsChat } from "./useSettingsChat";

/** Settings header: a new Settings chat on the machine these settings belong to. */
export function AskMtalkButton() {
  const { environment } = useSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const start = useStartSettingsChat(environment?.environmentId ?? primaryEnvironmentId);
  if (start === null) return null;
  return (
    <Button size="xs" variant="ghost" onClick={() => void start()}>
      <MessageSquareIcon className="size-3.5" />
      <span className="max-sm:sr-only">
        <T>Ask mTalk</T>
      </span>
    </Button>
  );
}
