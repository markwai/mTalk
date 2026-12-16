import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  ANTIGRAVITY_AUTH_METHODS,
  type AntigravityAuthMethod,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useRef, useState } from "react";
import { ArrowUpCircleIcon, ChevronDownIcon, Trash2Icon } from "lucide-react";

import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { EnvironmentName } from "../EnvironmentName";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SettingsRow } from "./settingsLayout";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useFormattingLocale } from "~/i18n/I18nProvider";

interface ProviderSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly binaryPath?: string | undefined;
  readonly authMethod?: AntigravityAuthMethod | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  readonly onEnable: () => void;
  // The name the user sees, such as "Antigravity" or "Claude Code".
  readonly displayName: string;
  // Antigravity can also download a runtime mTalk manages, next to a CLI on PATH.
  readonly managedRuntime?: boolean;
}

export function readAntigravityAuthMethod(config: unknown): AntigravityAuthMethod {
  const value =
    config !== null && typeof config === "object" && "authMethod" in config
      ? config.authMethod
      : undefined;
  return (
    ANTIGRAVITY_AUTH_METHODS.find((method) => method.value === value)?.value ?? "oauth-personal"
  );
}

/** Install and sign-in for a provider that reports it can install itself, as Antigravity does. */
export function ProviderSetupSection(props: ProviderSetupSectionProps) {
  const gt = useGT();
  const name = props.displayName;
  return (
    <section
      aria-label={gt`${{ name }} setup`}
      className="@container/setup divide-y divide-border/50 text-xs [&_[data-slot=settings-row]]:rounded-none"
    >
      {!props.enabled ? (
        <SettingsRow
          className="@max-lg/setup:[&>div:first-child]:flex @max-lg/setup:[&>div:first-child]:items-stretch @max-lg/setup:[&>div:first-child]:gap-3"
          title={gt`Environment`}
          description={gt`Device that runs this provider.`}
          control={
            <div className="flex min-w-0 flex-col gap-2 sm:items-end">
              <EnvironmentName
                environmentId={props.environmentId}
                label={props.environmentLabel}
                labelClassName="text-muted-foreground"
              />
              {!props.readOnly ? (
                <Button size="sm" variant="outline" onClick={props.onEnable}>
                  {gt`Enable ${{ name }}`}
                </Button>
              ) : null}
            </div>
          }
        />
      ) : null}
      {props.readOnly ? (
        <SettingsRow title={gt`Setup unavailable`} description={gt`Provider setup is read-only.`} />
      ) : props.provider?.setup === undefined ? (
        <SettingsRow
          title={gt`Update required`}
          description={gt`Update this environment to manage ${{ name }}.`}
        />
      ) : (
        <ProviderSetupActions
          key={`${props.environmentId}:${props.instanceId}`}
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
          instanceId={props.instanceId}
          provider={props.provider}
          binaryPath={props.binaryPath}
          authMethod={props.authMethod ?? "oauth-personal"}
          enabled={props.enabled && props.provider.enabled}
          name={name}
          managedRuntime={props.managedRuntime ?? false}
        />
      )}
    </section>
  );
}

export function RuntimePopover({
  updateAvailable,
  children,
}: {
  readonly updateAvailable: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const label = updateAvailable ? gt`Update available` : gt`Runtime`;
  return (
    <Popover>
      <PopoverTrigger render={<Button size="xs" variant="ghost-muted" />}>
        {updateAvailable ? <ArrowUpCircleIcon /> : null}
        {label}
        <ChevronDownIcon />
      </PopoverTrigger>
      <PopoverPopup align="end" width="sm" aria-label={label}>
        <div className="grid gap-3 text-xs">{children}</div>
      </PopoverPopup>
    </Popover>
  );
}

function ProviderSetupActions({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  enabled,
  binaryPath,
  name,
  managedRuntime,
}: Pick<
  ProviderSetupSectionProps,
  "environmentId" | "environmentLabel" | "instanceId" | "enabled" | "binaryPath"
> & {
  readonly provider: ServerProvider;
  readonly authMethod: AntigravityAuthMethod;
  readonly name: string;
  readonly managedRuntime: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const megabytes = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const target = { environmentId, input: { instanceId } };
  const authQuery = useEnvironmentQuery(serverEnvironment.providerAuthState(target), useMessages());
  const installQuery = useEnvironmentQuery(
    serverEnvironment.providerInstallState(target),
    useMessages(),
  );
  const auth = authQuery.data;
  const installation = installQuery.data;
  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const removeInstall = useAtomCommand(
    serverEnvironment.removeProviderInstallation,
    commandOptions,
  );
  const [pendingLabel, setPendingLabel] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const authActive =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const installActive =
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying";
  const usesCustomBinary = Boolean(binaryPath?.trim());
  const installed =
    provider.installed || (!usesCustomBinary && installation?.installedVersion != null);
  const queryError = authQuery.error ?? installQuery.error;
  const actionsDisabled = pendingLabel !== null || queryError !== null;
  const installationStatusMessage =
    installation === null
      ? gt`Checking ${{ name }}.`
      : installation?.phase === "downloading"
        ? installation.totalBytes === null
          ? gt`Downloading ${{ downloaded: megabytes.format(installation.downloadedBytes / 1_000_000) }} MB.`
          : gt`Downloading ${{ downloaded: megabytes.format(installation.downloadedBytes / 1_000_000) }} MB of ${{ total: megabytes.format(installation.totalBytes / 1_000_000) }} MB.`
        : installation?.phase === "extracting"
          ? gt`Extracting ${{ name }}.`
          : installation?.phase === "verifying"
            ? gt`Checking ${{ name }}.`
            : usesCustomBinary
              ? enabled
                ? gt`The configured ${{ name }} binary is unavailable.`
                : gt`The configured ${{ name }} binary has not been checked.`
              : installation?.totalBytes
                ? gt`${{ size: Math.ceil(installation.totalBytes / 1_000_000) }} MB download.`
                : gt`Not installed.`;

  async function runCommand<A, E>(
    label: string,
    request: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<boolean> {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPendingLabel(label);
    setError(null);
    const settled = await settlePromise(request);
    pendingRef.current = false;
    setPendingLabel(null);
    if (settled._tag === "Failure") {
      setError(gt`Provider setup failed. Try again.`);
      return false;
    }
    const result = settled.value;
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Provider setup failed.`,
        );
      }
      return false;
    }
    return true;
  }

  async function removeRuntime() {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove the downloaded Antigravity runtime from ${{ environment: environmentLabel }}? Google sign-in and thread history are kept.`,
    );
    if (confirmed) {
      await runCommand(gt`Removing runtime`, () => removeInstall(target));
    }
  }

  // The vendor scripts stop at an installed CLI and cannot reinstall it.
  const canInstall =
    enabled &&
    provider.setup?.canInstall &&
    !usesCustomBinary &&
    (!installed ||
      managedRuntime ||
      (installation?.installedVersion &&
        provider.driver !== "claudeAgent" &&
        provider.driver !== "codex"));
  const updateAvailable = Boolean(
    canInstall &&
    installation?.installedVersion &&
    installation.version &&
    installation.version !== installation.installedVersion,
  );
  const installActions = (
    <div className="grid min-h-7 grid-cols-[1.75rem_minmax(0,1fr)] gap-2">
      <div className="col-start-2 row-start-1 grid">
        {installActive && installation.operationId ? (
          <Button
            size="sm"
            variant="outline"
            disabled={actionsDisabled}
            onClick={() => {
              const operationId = installation.operationId;
              if (!operationId) return;
              void runCommand(gt`Cancelling installation`, () =>
                cancelInstall({ environmentId, input: { instanceId, operationId } }),
              );
            }}
          >
            <T>Cancel installation</T>
          </Button>
        ) : !installActive && canInstall ? (
          <Button
            render={installed ? <PopoverClose /> : undefined}
            size="sm"
            variant={installed ? "outline" : "default"}
            disabled={actionsDisabled || authActive}
            onClick={() => void runCommand(gt`Starting installation`, () => startInstall(target))}
          >
            {installation?.installedVersion
              ? updateAvailable
                ? gt`Update ${{ name }}`
                : gt`Reinstall ${{ name }}`
              : installation?.phase === "failed" || installation?.phase === "cancelled"
                ? gt`Retry installation`
                : installed
                  ? gt`Install managed runtime`
                  : gt`Install ${{ name }}`}
          </Button>
        ) : null}
      </div>
      {installation?.canRemove && !installActive ? (
        <SharedTooltipTrigger
          render={
            <Button
              render={installed ? <PopoverClose /> : undefined}
              size="icon-sm"
              variant="ghost"
              className="col-start-1 row-start-1"
              aria-label={gt`Remove downloaded runtime`}
              disabled={actionsDisabled || authActive}
              onClick={() => void removeRuntime()}
            />
          }
          label={
            <>
              <T>Remove downloaded runtime</T>
            </>
          }
        >
          <Trash2Icon className="size-3.5" />
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
  const installFailure =
    installation?.phase === "failed" ? (installation.message ?? gt`Provider setup failed.`) : null;

  return (
    <div className="divide-y divide-border/50">
      {/* Keep the live region first so sibling divider rules do not add a divider after the last visible
       * row. */}
      <p className="sr-only" role="status">
        {pendingLabel ? `${pendingLabel}.` : null}
      </p>
      {installActive || (!installed && (enabled || usesCustomBinary)) ? (
        <SettingsRow
          title={gt`Runtime`}
          className="@max-lg/setup:[&>div:first-child]:flex @max-lg/setup:[&>div:first-child]:items-stretch @max-lg/setup:[&>div:first-child]:gap-3"
          description={gt`Install and manage ${{ name }}.`}
          status={
            <div className="space-y-2">
              {usesCustomBinary ? (
                <p className="text-muted-foreground">
                  <T>Uses the custom binary path below. Installation keeps that path.</T>
                </p>
              ) : null}
              {!installed && !provider.setup?.canInstall && !usesCustomBinary ? (
                <p className="text-muted-foreground">
                  <T>
                    Automatic installation unavailable. Set a binary path or use another
                    environment.
                  </T>
                </p>
              ) : null}
            </div>
          }
          control={
            <div className="flex w-full min-w-0 flex-col gap-2 @min-[32rem]/settings-row:w-56 @min-[32rem]/settings-row:text-right">
              <p role="status" className="min-h-4 text-muted-foreground tabular-nums">
                {installationStatusMessage}
              </p>
              <div className="h-1">
                {installation?.phase === "downloading" &&
                installation.totalBytes !== null &&
                installation.totalBytes > 0 ? (
                  <progress
                    aria-label={gt`${{ name }} download`}
                    // Forced-colors mode repaints the track and fill as Canvas, and
                    // appearance:auto cannot bring the native widget back: the
                    // preflight border reset marks every <progress> as author-styled,
                    // so Chromium keeps its fallback paint. Use system colors instead.
                    className="block h-1 w-full appearance-none overflow-hidden rounded-full bg-muted forced-colors:border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary forced-colors:[&::-moz-progress-bar]:bg-[Highlight] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary forced-colors:[&::-webkit-progress-value]:bg-[Highlight]"
                    value={installation.downloadedBytes}
                    max={installation.totalBytes}
                  />
                ) : null}
              </div>
              {!installActive &&
              !installFailure &&
              installation?.message &&
              installation.message !== installationStatusMessage ? (
                <p className="text-muted-foreground [overflow-wrap:anywhere]">
                  {installation.message}
                </p>
              ) : null}
              {installActions}
            </div>
          }
        />
      ) : null}

      {installed || authActive ? (
        <ProviderAuthenticationSection
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          instanceId={instanceId}
          provider={provider}
          readOnly={false}
        />
      ) : null}

      {installed && !installActive && (canInstall || installation?.canRemove) ? (
        <div className="flex justify-end px-3 py-1 sm:px-4">
          <RuntimePopover
            updateAvailable={
              updateAvailable && provider.versionAdvisory?.status !== "behind_latest"
            }
          >
            <p className="text-muted-foreground">
              {installation?.installedVersion
                ? gt`Installed.`
                : gt`Install and manage ${{ name }}.`}
            </p>
            {installActions}
          </RuntimePopover>
        </div>
      ) : null}

      {error || queryError || installFailure ? (
        <div className="grid gap-2 px-3 py-3 sm:px-4">
          <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
            {error ?? queryError ?? installFailure}
          </p>
          {queryError ? (
            <Button
              size="sm"
              variant="outline"
              className="w-fit"
              onClick={() => {
                authQuery.refresh();
                installQuery.refresh();
              }}
            >
              <T>Retry setup status</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
