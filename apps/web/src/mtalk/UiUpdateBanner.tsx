import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { RefreshCwIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { backgroundVoiceInput, hasPresentedActiveVoiceInput } from "~/speech/voiceInputSession";
import { useEnvironments } from "~/state/environments";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { runningThreadKeepAliveAtom } from "~/state/threads";
import { useThreadPopoutStore } from "~/threadPopoutStore";

const RELOAD_GUARD_KEY = "mtalk:ui-update-reloaded-build";

export function isRendererBusyForUiReload(options?: {
  readonly hasRunningThreads?: boolean;
}): boolean {
  if (options?.hasRunningThreads) {
    return true;
  }
  if (useThreadPopoutStore.getState().popouts.length > 0) {
    return true;
  }
  if (hasPresentedActiveVoiceInput() || backgroundVoiceInput() !== null) {
    return true;
  }
  if (typeof document === "undefined") return false;
  if (document.querySelector('[role="dialog"]')) {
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
 * Detects when the local mTalk backend switches to a different app-code build (either activating
 * a newer overlay or reverting to bundled app code). Auto-reloads when the window is idle; shows
 * a non-intrusive reload banner when the user has dialogs, pop-outs, voice input, active turns,
 * or draft composer text.
 */
export function UiUpdateBanner() {
  const gt = useGT();
  const localId = useAtomValue(localEnvironmentIdAtom);
  const runningThreads = useAtomValue(runningThreadKeepAliveAtom);
  const { environments } = useEnvironments();
  const [baselineBuildKey, setBaselineBuildKey] = useState<string | null>(null);
  const [dismissedBuildKey, setDismissedBuildKey] = useState<string | null>(null);

  const localEnv = localId ? environments.find((env) => env.environmentId === localId) : undefined;
  const mtalkBuild = localEnv?.serverConfig?.mtalkBuild;
  const rawBuildId = mtalkBuild?.appCodeBuildId ?? mtalkBuild?.commit ?? null;
  const overlayFlag = mtalkBuild?.overlayActive === true ? "overlay" : "bundled";
  const serverBuildKey = rawBuildId !== null ? `${overlayFlag}:${rawBuildId}` : null;

  let hasRunningThreads = false;
  for (const threadIds of runningThreads.values()) {
    if (threadIds.size > 0) {
      hasRunningThreads = true;
      break;
    }
  }

  if (serverBuildKey !== null && baselineBuildKey === null) {
    setBaselineBuildKey(serverBuildKey);
  }

  const pendingBuildKey =
    serverBuildKey !== null && baselineBuildKey !== null && serverBuildKey !== baselineBuildKey
      ? serverBuildKey
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Triggers one-shot browser reload when idle after backend switches to a different app-code build.
  useEffect(() => {
    if (!pendingBuildKey || dismissedBuildKey === pendingBuildKey) return;
    if (
      shouldAutoReloadForUiUpdate({
        nextBuildId: pendingBuildKey,
        isBusy: isRendererBusyForUiReload({ hasRunningThreads }),
      })
    ) {
      window.location.reload();
    }
  }, [pendingBuildKey, dismissedBuildKey, hasRunningThreads]);

  if (!pendingBuildKey || dismissedBuildKey === pendingBuildKey) {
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
        onClick={() => setDismissedBuildKey(pendingBuildKey)}
      >
        <XIcon className="size-3" />
      </Button>
    </div>
  );
}
