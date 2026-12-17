import { useAtomValue } from "@effect/atom-react";
import type { MtalkUpdateCheckResult } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ArrowDownToLineIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useUpdateEverythingRun } from "~/components/sidebar/updateEverythingRun";
import { useStableCallback } from "~/hooks/useStableCallback";
import { updateMtalkAppFromSettings, useMtalkAppUpdateBusy } from "./appUpdateRuntime";
import { useAtomCommand } from "../state/use-atom-command";
import { mtalkRemoteEnvironment } from "./remoteState";

function failCommand(cause: unknown): never {
  throw new Error(String(cause));
}

export function MtalkAppUpdateSection() {
  const gt = useGT();
  const primaryEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const updateRun = useUpdateEverythingRun();
  const appUpdateBusy = useMtalkAppUpdateBusy();
  const checkUpdate = useStableCallback(
    useAtomCommand(mtalkRemoteEnvironment.updateCheck, {
      reportFailure: false,
    }),
  );
  const [updateCheck, setUpdateCheck] = useState<MtalkUpdateCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [blockedByTurns, setBlockedByTurns] = useState<{
    readonly count: number;
    readonly message: string;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads current app build info and checks latest GitHub Release on mount
  useEffect(() => {
    if (!primaryEnvironmentId) return;
    let cancelled = false;
    void checkUpdate({ environmentId: primaryEnvironmentId, input: {} })
      .then((res) => {
        if (!cancelled && res._tag === "Success") {
          setUpdateCheck(res.value);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [primaryEnvironmentId, checkUpdate]);

  if (!primaryEnvironmentId) return null;

  const handleCheck = async () => {
    setChecking(true);
    try {
      const res = await checkUpdate({ environmentId: primaryEnvironmentId, input: {} });
      if (res._tag === "Success") {
        setUpdateCheck(res.value);
        if (res.value.updateAvailable) {
          toastManager.add({
            type: "success",
            title: gt`Update available (${{ tag: res.value.latestTag ?? "" }})`,
          });
        }
      } else {
        failCommand(res.cause);
      }
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Could not check for updates`,
        description: err instanceof Error ? err.message : String(err),
      });
    }

    setChecking(false);
  };

  const handleApply = async (force = false) => {
    if (!updateCheck?.latestTag) return;
    setBlockedByTurns(null);
    const result = await updateMtalkAppFromSettings({
      environmentId: primaryEnvironmentId,
      label: gt`This Mac`,
      tag: updateCheck.latestTag,
      local: true,
      ...(force ? { force: true } : {}),
    });
    if (result?.blockedByActiveWork) {
      setBlockedByTurns({
        count: result.activeTurnCount ?? 1,
        message: result.failure ?? gt`Active agent turns are running.`,
      });
    }
    if (result?.check) setUpdateCheck(result.check);
  };

  return (
    <SettingsSection id="app-updates" title={gt`Updates`}>
      <SettingsRow
        title={gt`Desktop app`}
        description={
          <>
            {updateCheck?.current.releaseTag ? (
              <>
                <T>
                  Running{" "}
                  <span className="font-mono text-foreground">
                    <Var>{updateCheck.current.releaseTag}</Var>
                  </span>
                </T>
                {updateCheck.current.commit ? (
                  <span className="font-mono"> ({updateCheck.current.commit})</span>
                ) : null}
                {updateCheck.current.overlayActive &&
                updateCheck.current.components?.shell.releaseTag ? (
                  <span className="text-muted-foreground">
                    {" · "}
                    <T>
                      app-code overlay on shell{" "}
                      <span className="font-mono">
                        <Var>{updateCheck.current.components.shell.releaseTag}</Var>
                      </span>
                    </T>
                  </span>
                ) : null}
              </>
            ) : (
              <T>Running local build</T>
            )}
            <span role="status">
              {checking ? (
                <>
                  {" · "}
                  {gt`Checking…`}
                </>
              ) : updateCheck?.latestTag && !updateCheck.updateAvailable ? (
                <>
                  {" · "}
                  <span className="text-success">
                    <T>Up to date</T>
                  </span>
                </>
              ) : null}
            </span>
          </>
        }
        status={
          blockedByTurns ? (
            <div className="flex flex-wrap items-center gap-2 text-warning">
              <span>{blockedByTurns.message}</span>
              <Button
                size="xs"
                variant="destructive"
                disabled={appUpdateBusy}
                onClick={() => void handleApply(true)}
              >
                <T>Restart now</T>
              </Button>
            </div>
          ) : updateCheck?.updateAvailable && updateCheck.current.canSelfUpdate ? (
            updateCheck.plannedTier === "app-code" ? (
              <T>
                Fast app-code update: restarts the local server without replacing mTalk.app. Refuses
                to restart while agent turns or background commands are active unless overridden;
                open terminals will be interrupted.
              </T>
            ) : (
              <T>
                Updates restart the app and any installed background service, interrupting running
                turns and terminals.
              </T>
            )
          ) : null
        }
        control={
          <div className="flex flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
            {updateCheck?.updateAvailable && updateCheck.latestTag ? (
              updateCheck.current.canSelfUpdate ? (
                <Button
                  size="sm"
                  disabled={
                    appUpdateBusy ||
                    Boolean(updateRun?.machines.some((machine) => machine.result === null))
                  }
                  onClick={() => void handleApply()}
                >
                  <ArrowDownToLineIcon className="size-3.5" />
                  {appUpdateBusy ? (
                    <T>Downloading &amp; restarting…</T>
                  ) : (
                    <T>
                      Update to <Var>{updateCheck.latestTag}</Var>
                    </T>
                  )}
                </Button>
              ) : updateCheck.releaseUrl ? (
                <Button
                  size="sm"
                  variant="outline"
                  render={<a href={updateCheck.releaseUrl} target="_blank" rel="noreferrer" />}
                >
                  <T>
                    Release <Var>{updateCheck.latestTag}</Var>
                  </T>
                  <ExternalLinkIcon className="size-3" />
                </Button>
              ) : null
            ) : null}

            <Button
              variant="outline"
              size="sm"
              disabled={checking}
              onClick={() => void handleCheck()}
            >
              <RefreshCwIcon className={`size-3.5 ${checking ? "animate-spin" : ""}`} />
              <T>Check for updates</T>
            </Button>
          </div>
        }
      />
    </SettingsSection>
  );
}
