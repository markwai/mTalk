import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { RefreshCwIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { useEnvironments } from "~/state/environments";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";

const RELOAD_GUARD_KEY = "mtalk:ui-update-reloaded-build";

export function isRendererBusyForUiReload(): boolean {
  if (typeof document === "undefined") return false;
  if (document.querySelector('[role="dialog"], [data-voice-recording="true"]')) {
    return true;
  }
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
    if (active.value.trim().length > 0) return true;
  } else if (active instanceof HTMLElement && active.isContentEditable) {
    if ((active.textContent ?? "").trim().length > 0) return true;
  }
  return false;
}

export function shouldAutoReloadForUiUpdate(input: {
  readonly nextBuildId: string;
  readonly isBusy: boolean;
  readonly getStorage?: () => Storage;
}): boolean {
  if (input.isBusy) return false;
  try {
    const storage = (input.getStorage ?? (() => window.sessionStorage))();
    if (storage.getItem(RELOAD_GUARD_KEY) === input.nextBuildId) {
      return false;
    }
    storage.setItem(RELOAD_GUARD_KEY, input.nextBuildId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Detects when the local mTalk backend activates a newer app-code overlay (`appCodeBuildId`).
 * Auto-reloads when the window is idle; shows a non-intrusive reload banner when the user is busy.
 */
export function UiUpdateBanner() {
  const gt = useGT();
  const localId = useAtomValue(localEnvironmentIdAtom);
  const { environments } = useEnvironments();
  const [baselineBuildId, setBaselineBuildId] = useState<string | null>(null);
  const [dismissedBuildId, setDismissedBuildId] = useState<string | null>(null);

  const localEnv = localId ? environments.find((env) => env.environmentId === localId) : undefined;
  const serverBuildId = localEnv?.serverConfig?.mtalkBuild?.appCodeBuildId ?? null;
  const overlayActive = localEnv?.serverConfig?.mtalkBuild?.overlayActive === true;

  if (serverBuildId !== null && baselineBuildId === null) {
    setBaselineBuildId(serverBuildId);
  } else if (serverBuildId !== null && !overlayActive && baselineBuildId !== serverBuildId) {
    setBaselineBuildId(serverBuildId);
  }

  const pendingBuildId =
    serverBuildId !== null &&
    baselineBuildId !== null &&
    serverBuildId !== baselineBuildId &&
    overlayActive
      ? serverBuildId
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Triggers one-shot browser reload when idle after backend activates a new overlay build.
  useEffect(() => {
    if (!pendingBuildId) return;
    if (
      shouldAutoReloadForUiUpdate({
        nextBuildId: pendingBuildId,
        isBusy: isRendererBusyForUiReload(),
      })
    ) {
      window.location.reload();
    }
  }, [pendingBuildId]);

  if (!pendingBuildId || dismissedBuildId === pendingBuildId) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed right-4 bottom-4 z-50 flex items-center gap-2 rounded-lg border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg"
    >
      <RefreshCwIcon className="size-3.5 text-primary" />
      <span>
        <T>UI updated</T>
      </span>
      <Button size="xs" onClick={() => window.location.reload()}>
        <T>Reload</T>
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Dismiss`}
        onClick={() => setDismissedBuildId(pendingBuildId)}
      >
        <XIcon className="size-3" />
      </Button>
    </div>
  );
}
