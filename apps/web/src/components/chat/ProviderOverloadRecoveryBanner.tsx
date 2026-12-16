import { msg, useGT, useMessages } from "gt-react";
import type {
  OrchestrationV2LimitRecovery,
  OrchestrationV2LimitRecoveryUpdate,
  RunId,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button, InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { MessageResolver } from "../../i18n/messages";

type RecoveryProps = {
  runId: RunId;
  resetAt: string | null;
  stoppedAt: string;
  settled: boolean;
  requestPending: boolean;
  autoRetryEnabled: boolean;
  canResume: boolean;
  recovery: OrchestrationV2LimitRecovery | null;
  timestampFormat: TimestampFormat;
  onChange: (recovery: OrchestrationV2LimitRecoveryUpdate) => Promise<void>;
  onRetry: () => void;
};

function parseEpochMs(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function state(props: RecoveryProps) {
  const canRetry = !props.settled && !props.requestPending && props.canResume;
  const canSchedule =
    props.autoRetryEnabled &&
    canRetry &&
    props.resetAt !== null &&
    Date.parse(props.resetAt) > Date.parse(props.stoppedAt);
  const scheduled =
    canSchedule &&
    props.recovery?.kind === "provider_overload" &&
    props.recovery.runId === props.runId &&
    props.recovery.autoResume;
  return { canRetry, canSchedule, scheduled };
}

export function useProviderOverloadRecoveryBannerItem(
  props: RecoveryProps | null,
  providedResolve?: MessageResolver,
): ComposerBannerStackItem | null {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const resetPassed = useDeadlinePassed(parseEpochMs(props?.resetAt ?? null));
  if (props === null) return null;
  return providerOverloadRecoveryBannerItem(props, resetPassed, resolve);
}

function providerOverloadRecoveryBannerItem(
  props: RecoveryProps,
  resetPassed: boolean,
  resolve: MessageResolver,
): ComposerBannerStackItem {
  const { canRetry, canSchedule, scheduled } = state(props);
  const scheduledAt = scheduled ? (props.recovery?.resetAt ?? props.resetAt) : props.resetAt;
  const formatted =
    scheduledAt === null
      ? null
      : formatUpcomingTimestamp(scheduledAt, props.timestampFormat, undefined, undefined, resolve);
  return {
    id: `provider-overload-recovery:${props.runId}`,
    variant: "warning",
    group: "environment",
    icon: <RefreshCwIcon />,
    title: resolve(msg("Provider busy")),
    description: scheduled
      ? resolve(msg`Retries ${{ time: formatted ?? resolve(msg("during the retry window")) }}`)
      : canSchedule
        ? resolve(msg("Retry manually or arm an overnight retry."))
        : resolve(msg("Retry manually.")),
    actions: (
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
        <Button size="xs" variant="ghost" disabled={!canRetry} onClick={props.onRetry}>
          {resolve(msg("Retry now"))}
        </Button>
        {canSchedule ? (
          <OverloadRecoveryToggle {...props} scheduled={scheduled} resetPassed={resetPassed} />
        ) : null}
      </span>
    ),
  };
}

function OverloadRecoveryToggle(
  props: RecoveryProps & { scheduled: boolean; resetPassed: boolean },
) {
  const gt = useGT();
  const m = useMessages();
  const [pending, setPending] = useState(false);
  async function toggle() {
    const resetAt = props.scheduled ? (props.recovery?.resetAt ?? props.resetAt) : props.resetAt;
    if (resetAt === null) return;
    setPending(true);
    try {
      await props.onChange({
        runId: props.runId,
        resetAt,
        kind: "provider_overload",
        autoResume: !props.scheduled,
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not change overload retry")),
        description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
      });
    } finally {
      setPending(false);
    }
  }
  return (
    <InlineButton touchTarget="padded" disabled={pending} onClick={() => void toggle()}>
      {pending
        ? gt`Saving...`
        : props.scheduled
          ? gt`Cancel overnight retry`
          : props.resetPassed
            ? gt`Arm retry`
            : gt`Retry overnight`}
    </InlineButton>
  );
}
