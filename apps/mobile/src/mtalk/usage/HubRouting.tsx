import { useAtomValue } from "@effect/atom-react";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import {
  hubRoutingReasonLabel,
  normalizeHubRoutingPatterns,
  previewAccountsFromStates,
  previewHubRoutingMatches,
  supportsHubRouting,
} from "@t3tools/client-runtime/mtalk/usage/hubRouting";
import type { EnvironmentId, HubRoutingProvider, HubRoutingSnapshot } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Switch, View } from "react-native";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useMessageTimeFormatter } from "../../features/threads/useMessageTimeFormatter";
import { useNowMinuteMs } from "../../lib/clock";
import { useStableCallback } from "../../lib/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usageSourceAtoms } from "./state";

function MobileTierEditor({
  provider,
  title,
  patterns,
  onChange,
  previewAccounts,
  disabled,
}: {
  readonly provider: HubRoutingProvider;
  readonly title: string;
  readonly patterns: readonly string[];
  readonly onChange: (next: readonly string[]) => void;
  readonly previewAccounts: ReturnType<typeof previewAccountsFromStates>;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const preview = previewHubRoutingMatches(patterns, previewAccounts, provider);

  const add = () => {
    const next = normalizeHubRoutingPatterns([...patterns, draft]);
    if (next.length !== patterns.length) onChange(next);
    setDraft("");
  };

  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= patterns.length) return;
    const copy = [...patterns];
    const [item] = copy.splice(index, 1);
    copy.splice(target, 0, item!);
    onChange(copy);
  };

  return (
    <View className="gap-2 rounded-xl bg-grouped-card p-3">
      <Text className="text-xs font-t3-medium text-foreground">{title}</Text>
      {preview.tiers.length === 0 ? (
        <Text className="text-xs text-foreground-muted">
          <T>No tier rules yet. All accounts sort by soonest weekly reset.</T>
        </Text>
      ) : (
        preview.tiers.map((tier, index) => (
          <View
            key={`${provider}:${tier.pattern}`}
            className="gap-1 rounded-lg border border-border-subtle p-2.5"
          >
            <View className="flex-row items-center justify-between gap-2">
              <Text selectable className="min-w-0 flex-1 text-xs font-t3-medium text-foreground">
                {tier.pattern}
              </Text>
              {!disabled ? (
                <View className="flex-row gap-1">
                  <Button
                    label={gt`Up`}
                    tone="text"
                    disabled={index === 0}
                    onPress={() => move(index, -1)}
                  />
                  <Button
                    label={gt`Down`}
                    tone="text"
                    disabled={index === preview.tiers.length - 1}
                    onPress={() => move(index, 1)}
                  />
                  <Button
                    label={gt`Remove`}
                    tone="text"
                    onPress={() => onChange(patterns.filter((_, i) => i !== index))}
                  />
                </View>
              ) : null}
            </View>
            {tier.matched.length > 0 ? (
              <Text className="text-3xs text-foreground-muted">
                {gt`Matches: ${{ accounts: tier.matched.join(", ") }}`}
              </Text>
            ) : (
              <Text className="text-3xs text-warning-foreground">
                <T>Matches 0 accounts on this Mac</T>
              </Text>
            )}
          </View>
        ))
      )}
      <Text className="text-3xs text-foreground-muted">
        {gt`Other accounts (last): ${{ accounts: preview.unmatched.length > 0 ? preview.unmatched.join(", ") : gt`none` }}`}
      </Text>
      {!disabled ? (
        <View className="flex-row items-center gap-2">
          <AppTextInput
            className="min-h-10 flex-1 rounded-xl border border-border-subtle px-3 text-xs text-foreground"
            accessibilityLabel={gt`Add ${{ provider: title }} pattern`}
            placeholder={gt`e.g. mark* or *@hamming.ai`}
            autoCapitalize="none"
            autoCorrect={false}
            value={draft}
            onChangeText={setDraft}
          />
          <Button label={gt`Add tier`} disabled={!draft.trim()} onPress={add} />
        </View>
      ) : null}
    </View>
  );
}

export function HubRoutingSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canManage = useAtomValue(usageSourceAtoms.hubRoutingSave.permissionAtom(environmentId));
  const loadCmd = useAtomCommand(usageSourceAtoms.hubRoutingGet, { reportFailure: false });
  const saveCmd = useAtomCommand(usageSourceAtoms.hubRoutingSave, { reportFailure: false });
  const runCmd = useAtomCommand(usageSourceAtoms.hubRoutingRun, { reportFailure: false });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const formatTime = useMessageTimeFormatter();
  const nowMs = useNowMinuteMs();

  const [snapshot, setSnapshot] = useState<HubRoutingSnapshot | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [fableReserve, setFableReserve] = useState(true);
  const [claudeTiers, setClaudeTiers] = useState<readonly string[]>([]);
  const [codexTiers, setCodexTiers] = useState<readonly string[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const dirtyRef = useRef(false);
  const loadSeqRef = useRef(0);
  const lastSourcesKeyRef = useRef<string | null>(null);

  const markDirty = useStableCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirty(next);
  });

  const supported = supportsHubRouting(config);

  const hydrate = useStableCallback((next: HubRoutingSnapshot) => {
    setSnapshot(next);
    setEnabled(next.policy.enabled);
    setFableReserve(next.policy.fableReserve);
    setClaudeTiers(next.policy.tiers.claude);
    setCodexTiers(next.policy.tiers.codex);
    markDirty(false);
  });

  const load = useStableCallback(async (options?: { readonly preserveDraft?: boolean }) => {
    if (!supported) return;
    const seq = ++loadSeqRef.current;
    const result = await loadCmd({ environmentId, input: undefined });
    if (seq !== loadSeqRef.current) return;
    if (result._tag === "Success") {
      if (options?.preserveDraft && dirtyRef.current) {
        setSnapshot(result.value);
      } else {
        hydrate(result.value);
      }
      setError(null);
    } else {
      setError(usageCommandError(result, m));
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads hub routing state when Usage sources opens
  useEffect(() => {
    if (!supported) return;
    void load();
  }, [supported, load]);

  const sourcesCheckedKey = (config?.usageLimitSources ?? [])
    .filter((source) => source.kind === "cliproxy")
    .map(
      (source) =>
        `${source.id}:${source.checkedAt}:${(source.hubAccountStates ?? [])
          .map((s) => `${s.id}=${s.priority ?? ""}:${s.keptForFable ? 1 : 0}:${s.disabled ? 1 : 0}`)
          .join(",")}`,
    )
    .join("|");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes routing status when background passes update usage source snapshots
  useEffect(() => {
    if (!supported) return;
    if (lastSourcesKeyRef.current === null) {
      lastSourcesKeyRef.current = sourcesCheckedKey;
      return;
    }
    if (lastSourcesKeyRef.current === sourcesCheckedKey) return;
    lastSourcesKeyRef.current = sourcesCheckedKey;
    void load({ preserveDraft: true });
  }, [supported, sourcesCheckedKey, load]);

  if (!supported) return null;

  const excludedPreviewSources = new Set(
    (snapshot?.hubs ?? [])
      .filter((hub) => hub.reason === "remote" || hub.reason === "disabled")
      .map((hub) => hub.sourceId),
  );
  const states = (config?.usageLimitSources ?? []).flatMap((source) =>
    source.kind === "cliproxy" && !excludedPreviewSources.has(source.id)
      ? (source.hubAccountStates ?? [])
      : [],
  );
  const previewAccounts = previewAccountsFromStates(states);
  const editable = canManage && (snapshot?.writable ?? false);

  const save = async () => {
    const seq = ++loadSeqRef.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await saveCmd({
      environmentId,
      input: {
        enabled,
        tiers: {
          claude: [...normalizeHubRoutingPatterns(claudeTiers)],
          codex: [...normalizeHubRoutingPatterns(codexTiers)],
        },
        fableReserve,
      },
    });
    setBusy(false);
    if (seq !== loadSeqRef.current) return;
    if (result._tag === "Success") {
      hydrate(result.value);
      setNotice(
        result.value.source === "fleet"
          ? gt`Saved to fleet config repo and applied locally.`
          : gt`Saved locally and applied.`,
      );
    } else {
      setError(usageCommandError(result, m));
    }
  };

  const runNow = async () => {
    const seq = ++loadSeqRef.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await runCmd({ environmentId, input: {} });
    setBusy(false);
    if (seq !== loadSeqRef.current) return;
    if (result._tag === "Success") {
      setSnapshot(result.value);
      setNotice(gt`Routing pass completed.`);
    } else {
      setError(usageCommandError(result, m));
    }
  };

  const togglePause = async (paused: boolean) => {
    setBusy(true);
    setError(null);
    const result = await updateSettings({
      environmentId,
      input: { patch: { mtalkHubRoutingPaused: paused } },
    });
    setBusy(false);
    if (result._tag === "Success") {
      await load({ preserveDraft: true });
    } else {
      setError(usageCommandError(result, m));
    }
  };

  const policySourceLabel =
    snapshot?.source === "fleet"
      ? gt`Synced via fleet config repo`
      : snapshot?.source === "local"
        ? gt`Saved on this Mac only`
        : gt`Not configured yet`;

  return (
    <View className="gap-3 border-t border-border-subtle pt-4">
      <View className="flex-row items-center justify-between gap-3">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-base font-t3-medium text-foreground">
            <T>Hub routing priority</T>
          </Text>
          <Text className="text-xs text-foreground-muted">{policySourceLabel}</Text>
        </View>
        <Switch
          value={enabled}
          disabled={!editable || busy}
          onValueChange={(value) => {
            setEnabled(value);
            markDirty(true);
          }}
        />
      </View>

      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}

      {snapshot ? (
        <>
          <View className="flex-row items-center justify-between gap-3">
            <View className="min-w-0 flex-1">
              <Text className="text-sm text-foreground">
                <T>Pause routing on this Mac</T>
              </Text>
              <Text className="text-xs text-foreground-muted">
                <T>Releases Fable keeps and pauses priority writes on this Mac.</T>
              </Text>
            </View>
            <Switch
              value={snapshot.paused}
              disabled={!canManage || busy}
              onValueChange={(value) => void togglePause(value)}
            />
          </View>

          <View className="flex-row items-center justify-between gap-3">
            <View className="min-w-0 flex-1">
              <Text className="text-sm text-foreground">
                <T>Reserve Claude logins for Fable at 75% weekly</T>
              </Text>
              <Text className="text-xs text-foreground-muted">
                <T>
                  Keeps Claude accounts at 75%+ weekly for Fable while another account can serve
                  other models.
                </T>
              </Text>
            </View>
            <Switch
              value={fableReserve}
              disabled={!editable || busy}
              onValueChange={(value) => {
                setFableReserve(value);
                markDirty(true);
              }}
            />
          </View>

          <Text className="text-xs text-foreground-muted">
            <T>
              Codex accounts at 99%+ weekly drop behind available accounts (best-effort credit
              avoidance; if every Codex account is at 99%+, fill-first still spends credits on the
              top account).
            </T>
          </Text>

          <MobileTierEditor
            provider="claude"
            title={gt`Claude tiers`}
            patterns={claudeTiers}
            onChange={(next) => {
              setClaudeTiers(next);
              markDirty(true);
            }}
            previewAccounts={previewAccounts}
            disabled={!editable || busy}
          />
          <MobileTierEditor
            provider="codex"
            title={gt`Codex tiers`}
            patterns={codexTiers}
            onChange={(next) => {
              setCodexTiers(next);
              markDirty(true);
            }}
            previewAccounts={previewAccounts}
            disabled={!editable || busy}
          />

          {!snapshot.writable && snapshot.fleetConnected ? (
            <Text className="text-xs text-foreground-muted">
              <T>Connect GitHub on this Mac to edit the fleet routing policy.</T>
            </Text>
          ) : null}

          {notice ? <Text className="text-xs text-foreground-muted">{notice}</Text> : null}

          {canManage ? (
            <View className="flex-row flex-wrap gap-2">
              <Button
                label={gt`Save routing policy`}
                disabled={!editable || busy || !dirty}
                onPress={() => void save()}
              />
              {!snapshot.devServerBlocked ? (
                <Button
                  label={gt`Run routing now`}
                  tone="text"
                  disabled={busy}
                  onPress={() => void runNow()}
                />
              ) : null}
            </View>
          ) : null}

          {snapshot.hubs.map((hub) => {
            const reason = hubRoutingReasonLabel(hub.reason, m);
            return (
              <View key={hub.sourceId} className="gap-0.5 rounded-xl bg-grouped-card p-3">
                <Text className="text-xs font-t3-medium text-foreground">{hub.label}</Text>
                <Text className="text-3xs text-foreground-muted">
                  {reason ??
                    (hub.lastRunAt
                      ? gt`Last run ${{ time: formatTime(hub.lastRunAt, nowMs) }}`
                      : gt`Waiting for first pass`)}
                </Text>
                {hub.appliedPolicySavedAt ? (
                  <Text className="text-3xs text-foreground-muted">
                    {gt`Policy revision: ${{ time: formatTime(hub.appliedPolicySavedAt, nowMs) }}`}
                  </Text>
                ) : null}
                {hub.lastError ? (
                  <Text className="text-3xs text-danger-foreground">{hub.lastError}</Text>
                ) : null}
                {hub.warnings.map((warning) => (
                  <Text key={warning} className="text-3xs text-warning-foreground">
                    {warning}
                  </Text>
                ))}
              </View>
            );
          })}
        </>
      ) : null}
    </View>
  );
}
