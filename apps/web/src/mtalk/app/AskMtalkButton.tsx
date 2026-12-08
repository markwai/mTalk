import { T, useGT } from "gt-react";
import { MessageSquareIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useStartSettingsChat } from "./useSettingsChat";

/** Settings header: a new Settings chat on the machine these settings belong to. */
export function AskMtalkButton() {
  const gt = useGT();
  const { scope, environment, environments } = useSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // A chosen machine that is offline keeps the button, disabled, rather than chatting on another.
  const offline = environment === null ? (environments[0] ?? null) : null;
  // A chosen machine that is gone hides it: the primary is not the machine these settings name.
  const start = useStartSettingsChat(
    scope.kind === "unavailable"
      ? null
      : (environment?.environmentId ?? (offline === null ? primaryEnvironmentId : null)),
  );
  if (offline !== null) {
    const title = gt`${{ environment: offline.label }} is offline`;
    return (
      <Button size="xs" variant="ghost" disabled title={title} aria-description={title}>
        <MessageSquareIcon className="size-3.5" />
        <span className="max-sm:sr-only">
          <T>Ask mTalk</T>
        </span>
      </Button>
    );
  }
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
