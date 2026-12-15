import { useAtomValue } from "@effect/atom-react";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import {
  routingDraft,
  parseRoutingDraft,
  routingFields,
  hubRoutingPatternErrorLabel,
  hubRoutingReasonLabel,
  normalizeHubRoutingPatterns,
  previewAccountsFromStates,
  previewHubRoutingMatches,
  supportsHubRouting,
  supportsHubRoutingRegex,
  validateHubRoutingPattern,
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
  draft,
  onDraftChange,
  onChange,
  previewAccounts,
  disabled,
  allowRegex,
}: {
  readonly provider: HubRoutingProvider;
  readonly title: string;
  readonly patterns: readonly string[];
  readonly draft: string;
  readonly onDraftChange: (next: string) => void;
  readonly onChange: (next: readonly string[]) => void;
  readonly previewAccounts: ReturnType<typeof previewAccountsFromStates>;
  readonly disabled: boolean;
  readonly allowRegex: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const preview = previewHubRoutingMatches(patterns, previewAccounts, provider, { allowRegex });
  const draftErrorCode = draft.trim() ? validateHubRoutingPattern(draft) : null;
  const draftError = hubRoutingPatternErrorLabel(draftErrorCode, m);

  const add = () => {
    if (draftErrorCode) return;
    const next = normalizeHubRoutingPatterns([...patterns, draft]);
    if (next.length !== patterns.length) onChange(next);
    onDraftChange("");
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
            {tier.error ? (
              <Text accessibilityRole="alert" className="text-3xs text-danger-foreground">
                {hubRoutingPatternErrorLabel(tier.error, m)}
              </Text>
            ) : tier.matched.length > 0 ? (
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
        <View className="gap-1">
          <View className="flex-row items-center gap-2">
            <AppTextInput
              className="min-h-10 flex-1 rounded-xl border border-border-subtle px-3 text-xs text-foreground"
              accessibilityLabel={gt`Add ${{ provider: title }} pattern`}
              placeholder={
                allowRegex
                  ? gt`e.g. work*, *@example.com, or /^team\\+[12]/`
                  : gt`e.g. work* or *@example.com`
              }
              autoCapitalize="none"
              autoCorrect={false}
              value={draft}
              onChangeText={onDraftChange}
            />
            <Button
              label={gt`Add tier`}
              disabled={!draft.trim() || draftErrorCode !== null}
              onPress={add}
            />
          </View>
          {draftError ? (
            <Text accessibilityRole="alert" className="text-3xs text-danger-foreground">
              {draftError}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function HubRoutingSettings(props: { readonly environmentId: EnvironmentId }) {
  return <HubRoutingSettingsBody key={props.environmentId} {...props} />;
}

function HubRoutingSettingsBody({ environmentId }: { readonly environmentId: EnvironmentId }) {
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
  const [fableReserve, setFableReserve] = useState(false);
  const [rulesDraft, setRulesDraft] = useState(() => routingDraft());
  const rules = parseRoutingDraft(rulesDraft);
  const customizable = config?.environment?.capabilities?.usageControls === true;
  const [claudeTiers, setClaudeTiers] = useState<readonly string[]>([]);
  const [codexTiers, setCodexTiers] = useState<readonly string[]>([]);
  const [claudeDraft, setClaudeDraft] = useState("");
  const [codexDraft, setCodexDraft] = useState("");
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
  const regexSupported = supportsHubRoutingRegex(config);

  const hydrate = useStableCallback((next: HubRoutingSnapshot) => {
    setSnapshot(next);
    setEnabled(next.policy.enabled);
    setFableReserve(next.policy.fableReserve);
    setRulesDraft(routingDraft(next.policy.rules));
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
    if (lastSourcesKeyRef.current === sourcesCheckedKey || busy) return;
    lastSourcesKeyRef.current = sourcesCheckedKey;
    void load({ preserveDraft: true });
  }, [supported, sourcesCheckedKey, busy, load]);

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
  const hasInvalidPattern = [...claudeTiers, ...codexTiers].some(
    (pattern) => validateHubRoutingPattern(pattern) !== null,
  );
  const hasInvalidDraft =
    (claudeDraft.trim().length > 0 && validateHubRoutingPattern(claudeDraft) !== null) ||
    (codexDraft.trim().length > 0 && validateHubRoutingPattern(codexDraft) !== null);
  const editable = canManage && (snapshot?.writable ?? false);

  const save = async () => {
    loadSeqRef.current += 1;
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
        ...(customizable && rules ? { rules } : {}),
      },
    });
    loadSeqRef.current += 1;
    setBusy(false);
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
    loadSeqRef.current += 1;
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await runCmd({ environmentId, input: {} });
    loadSeqRef.current += 1;
    setBusy(false);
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
                <T>Reserve Claude logins for Fable</T>
              </Text>
              <Text className="text-xs text-foreground-muted">
                <T>Reserve only while another Claude account can serve other models.</T>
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

          {customizable ? (
            <View className="gap-2">
              {routingFields(m).map(({ id, label }) => (
                <View key={id} className="gap-1">
                  <Text className="text-xs text-foreground-muted">{label}</Text>
                  <AppTextInput
                    accessibilityLabel={label}
                    className="min-h-11 rounded-xl border border-border-subtle px-3 text-foreground"
                    keyboardType={id === "excludedModels" ? "default" : "number-pad"}
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={rulesDraft[id]}
                    editable={editable && !busy}
                    onChangeText={(value) => {
                      setRulesDraft({ ...rulesDraft, [id]: value });
                      markDirty(true);
                    }}
                  />
                </View>
              ))}
              {!rules ? (
                <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                  <T>Use 1–100%, reserve below the Claude limit, and at least one model pattern.</T>
                </Text>
              ) : null}
            </View>
          ) : null}

          <MobileTierEditor
            provider="claude"
            title={gt`Claude tiers`}
            patterns={claudeTiers}
            draft={claudeDraft}
            onDraftChange={setClaudeDraft}
            onChange={(next) => {
              setClaudeTiers(next);
              markDirty(true);
            }}
            previewAccounts={previewAccounts}
            disabled={!editable || busy}
            allowRegex={regexSupported}
          />
          <MobileTierEditor
            provider="codex"
            title={gt`Codex tiers`}
            patterns={codexTiers}
            draft={codexDraft}
            onDraftChange={setCodexDraft}
            onChange={(next) => {
              setCodexTiers(next);
              markDirty(true);
            }}
            previewAccounts={previewAccounts}
            disabled={!editable || busy}
            allowRegex={regexSupported}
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
                disabled={
                  !editable ||
                  busy ||
                  !dirty ||
                  hasInvalidPattern ||
                  hasInvalidDraft ||
                  (customizable && !rules)
                }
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
