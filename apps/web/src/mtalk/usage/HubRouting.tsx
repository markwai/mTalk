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
import type {
  EnvironmentId,
  HubRoutingProvider,
  HubRoutingSnapshot,
  ServerConfig,
  TimestampFormat,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { SettingsRow } from "../../components/settings/settingsLayout";
import { usePrimarySettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useStableCallback } from "../../hooks/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { type AtomCommandRunner, useAtomCommand } from "../../state/use-atom-command";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { usageSourceAtoms } from "./state";

function PatternTierEditor({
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
    if (next.length !== patterns.length) {
      onChange(next);
    }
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

  const remove = (index: number) => {
    onChange(patterns.filter((_, current) => current !== index));
  };

  return (
    <div className="space-y-2 rounded-lg border p-3">
      <div className="text-xs font-medium">{title}</div>
      {preview.tiers.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No tier rules yet. All accounts sort by soonest weekly reset.</T>
        </p>
      ) : (
        <div className="space-y-1.5">
          {preview.tiers.map((tier, index) => (
            <div
              key={`${provider}:${tier.pattern}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-1.5"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="text-xs font-mono">{tier.pattern}</div>
                {tier.error ? (
                  <p role="alert" className="text-3xs text-destructive">
                    {hubRoutingPatternErrorLabel(tier.error, m)}
                  </p>
                ) : tier.matched.length > 0 ? (
                  <p className="text-3xs text-muted-foreground break-words">
                    {gt`Matches: ${{ accounts: tier.matched.join(", ") }}`}
                  </p>
                ) : (
                  <p className="text-3xs text-warning">
                    <T>Matches 0 accounts on this Mac</T>
                  </p>
                )}
              </div>
              {!disabled ? (
                <div className="flex items-center gap-1">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Move ${{ pattern: tier.pattern }} up`}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUpIcon className="size-3" aria-hidden />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Move ${{ pattern: tier.pattern }} down`}
                    disabled={index === preview.tiers.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDownIcon className="size-3" aria-hidden />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Remove ${{ pattern: tier.pattern }}`}
                    onClick={() => remove(index)}
                  >
                    <Trash2Icon className="size-3" aria-hidden />
                  </Button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
      <div className="rounded-md bg-muted/40 px-2.5 py-1.5 text-3xs text-muted-foreground">
        <span className="font-medium">
          <T>Other accounts (last):</T>
        </span>{" "}
        {preview.unmatched.length > 0 ? preview.unmatched.join(", ") : <T>none</T>}
      </div>
      {!disabled ? (
        <div className="space-y-1">
          <div className="flex gap-2">
            <Input
              size="sm"
              className="flex-1"
              aria-label={gt`Add ${{ provider: title }} pattern`}
              placeholder={
                allowRegex
                  ? gt`e.g. work*, *@example.com, or /^team\\+[12]/`
                  : gt`e.g. work* or *@example.com`
              }
              value={draft}
              onChange={(event) => onDraftChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && draft.trim() && !draftErrorCode) {
                  event.preventDefault();
                  add();
                }
              }}
            />
            <Button
              size="xs"
              variant="outline"
              disabled={!draft.trim() || draftErrorCode !== null}
              onClick={add}
            >
              <PlusIcon className="size-3" aria-hidden />
              <T>Add tier</T>
            </Button>
          </div>
          {draftError ? (
            <p role="alert" className="text-3xs text-destructive">
              {draftError}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export type HubRoutingConfig = {
  readonly mtalkHubRouting?: boolean;
  readonly mtalkHubRoutingRegex?: boolean;
  readonly usageLimitSources?: ServerConfig["usageLimitSources"];
  readonly environment?: { readonly capabilities?: { readonly usageControls?: boolean } };
} | null;

export type HubRoutingCommands = {
  readonly load: AtomCommandRunner<typeof usageSourceAtoms.hubRoutingGet>;
  readonly save: AtomCommandRunner<typeof usageSourceAtoms.hubRoutingSave>;
  readonly run: AtomCommandRunner<typeof usageSourceAtoms.hubRoutingRun>;
};

type HubRoutingSettingsViewProps = {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  readonly config: HubRoutingConfig;
  readonly canManage: boolean;
  readonly commands: HubRoutingCommands;
  readonly updateSettings: ReturnType<typeof useUpdateEnvironmentSettings>;
  readonly timestampFormat: TimestampFormat;
  readonly clockMinute: string;
};

export function HubRoutingSettings({
  environmentId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canManage = useAtomValue(usageSourceAtoms.hubRoutingSave.permissionAtom(environmentId));
  const commands: HubRoutingCommands = {
    load: useAtomCommand(usageSourceAtoms.hubRoutingGet, { reportFailure: false }),
    save: useAtomCommand(usageSourceAtoms.hubRoutingSave, { reportFailure: false }),
    run: useAtomCommand(usageSourceAtoms.hubRoutingRun, { reportFailure: false }),
  };
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const clockMinute = useNowMinute();
  return (
    <HubRoutingSettingsView
      environmentId={environmentId}
      readOnly={readOnly}
      config={config}
      canManage={canManage}
      commands={commands}
      updateSettings={updateSettings}
      timestampFormat={timestampFormat}
      clockMinute={clockMinute}
    />
  );
}

/** Unsaved drafts belong to one environment, so switching environments starts fresh. */
export function HubRoutingSettingsView(props: HubRoutingSettingsViewProps) {
  return <HubRoutingSettingsBody key={props.environmentId} {...props} />;
}

function HubRoutingSettingsBody({
  environmentId,
  readOnly,
  config,
  canManage,
  commands,
  updateSettings,
  timestampFormat,
  clockMinute,
}: HubRoutingSettingsViewProps) {
  const gt = useGT();
  const m = useMessages();
  const { load: loadCmd, save: saveCmd, run: runCmd } = commands;
  const nowMs = Date.parse(`${clockMinute}:00Z`);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches hub routing snapshot from the selected server when mounted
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
  const editable = !readOnly && canManage && (snapshot?.writable ?? false);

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

  const togglePause = (paused: boolean) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    updateSettings(
      { mtalkHubRoutingPaused: paused },
      {
        onSaved: () => {
          setBusy(false);
          void load({ preserveDraft: true });
        },
        onFailed: () => {
          setBusy(false);
        },
      },
    );
  };

  const formatTime = (iso: string) =>
    formatDayAwareTimestamp(iso, timestampFormat, nowMs, undefined, m);

  const policySourceLabel =
    snapshot?.source === "fleet"
      ? gt`Synced via fleet config repo`
      : snapshot?.source === "local"
        ? gt`Saved on this Mac only`
        : gt`Not configured yet`;

  return (
    <div className="space-y-3 border-t pt-4">
      <SettingsRow
        title={gt`Hub routing priority`}
        description={
          <span>
            {policySourceLabel}
            {" · "}
            <T>
              Orders local CLIProxyAPI accounts by availability, your priority tiers, then soonest
              weekly reset.
            </T>
          </span>
        }
        control={
          <Switch
            checked={enabled}
            disabled={!editable || busy}
            onCheckedChange={(checked) => {
              setEnabled(checked);
              markDirty(true);
            }}
          />
        }
      />

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {snapshot ? (
        <>
          <SettingsRow
            title={gt`Pause routing on this Mac`}
            description={gt`Stops mTalk from updating priorities here and releases any Fable reservations on local hubs.`}
            control={
              <Switch
                checked={snapshot.paused}
                disabled={readOnly || !canManage || busy}
                onCheckedChange={togglePause}
              />
            }
          />

          <SettingsRow
            title={gt`Reserve Claude logins for Fable`}
            description={gt`Reserve only while another Claude account can serve other models.`}
            control={
              <Switch
                checked={fableReserve}
                disabled={!editable || busy}
                onCheckedChange={(checked) => {
                  setFableReserve(checked);
                  markDirty(true);
                }}
              />
            }
          />

          {customizable ? (
            <div className="grid gap-3 md:grid-cols-2">
              {routingFields(m).map(({ id, label }) => (
                <label key={id} className="grid gap-1 text-xs text-muted-foreground">
                  {label}
                  <Input
                    value={rulesDraft[id]}
                    disabled={!editable || busy}
                    inputMode={id === "excludedModels" ? "text" : "numeric"}
                    onChange={(event) => {
                      setRulesDraft({ ...rulesDraft, [id]: event.target.value });
                      markDirty(true);
                    }}
                  />
                </label>
              ))}
              {!rules ? (
                <p role="alert" className="text-xs text-destructive">
                  <T>Use 1–100%, reserve below the Claude limit, and at least one model pattern.</T>
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="grid gap-3 md:grid-cols-2">
            <PatternTierEditor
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
            <PatternTierEditor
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
          </div>

          {!snapshot.writable && snapshot.fleetConnected ? (
            <p className="text-xs text-muted-foreground">
              <T>Connect GitHub on this Mac to edit the fleet routing policy.</T>
            </p>
          ) : null}

          {notice ? (
            <p role="status" className="text-xs text-muted-foreground">
              {notice}
            </p>
          ) : null}

          {!readOnly && canManage ? (
            <div className="flex flex-wrap gap-2">
              <Button
                size="xs"
                disabled={
                  !editable ||
                  busy ||
                  !dirty ||
                  hasInvalidPattern ||
                  hasInvalidDraft ||
                  (customizable && !rules)
                }
                onClick={() => void save()}
              >
                <T>Save routing policy</T>
              </Button>
              {!snapshot.devServerBlocked ? (
                <Button size="xs" variant="outline" disabled={busy} onClick={() => void runNow()}>
                  <T>Run routing now</T>
                </Button>
              ) : null}
            </div>
          ) : null}

          {snapshot.hubs.length > 0 ? (
            <div className="space-y-1.5">
              {snapshot.hubs.map((hub) => {
                const reason = hubRoutingReasonLabel(hub.reason, m);
                return (
                  <div
                    key={hub.sourceId}
                    className="rounded-lg border px-3 py-2 text-xs space-y-0.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">{hub.label}</span>
                      <span className="text-muted-foreground">
                        {reason ??
                          (hub.lastRunAt
                            ? gt`Last run ${{ time: formatTime(hub.lastRunAt) }}`
                            : gt`Waiting for first pass`)}
                      </span>
                    </div>
                    {hub.appliedPolicySavedAt ? (
                      <p className="text-3xs text-muted-foreground">
                        {gt`Policy revision: ${{ time: formatTime(hub.appliedPolicySavedAt) }}`}
                      </p>
                    ) : null}
                    {hub.lastError ? (
                      <p className="text-3xs text-destructive">{hub.lastError}</p>
                    ) : null}
                    {hub.warnings.map((warning) => (
                      <p key={warning} className="text-3xs text-warning">
                        {warning}
                      </p>
                    ))}
                  </div>
                );
              })}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
