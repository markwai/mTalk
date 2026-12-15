import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";
import {
  defaultSortDirection,
  sortUsageAccountRows,
  summarizeAccountCapabilities,
  type SortDirection,
  type UsageAccountSortKey,
} from "@t3tools/client-runtime/mtalk/usage/accountTable";
import { hubProviderForDriver } from "@t3tools/client-runtime/mtalk/usage/hubAccounts";
import { supportsHubCapabilityProbe } from "@t3tools/client-runtime/mtalk/usage/hubRouting";
import { moveUsageAccountOrder } from "@t3tools/client-runtime/mtalk/usage/rows";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { usageAccountOrderAtom, usageSourceAtoms } from "./state";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AccountOrderSection, OrderedAccount } from "./AccountOrder";
import { HubAccountsButton } from "./HubAccounts";
import { UsageHubPanel } from "./UsageHubPanel";
import { useNowMinute } from "../../hooks/useNowMinute";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  ProviderDriverKind,
  type EnvironmentId,
  type ServerProviderUsageWindow,
  type UsageAccountOrder,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import {
  collectUsageAccountGroups,
  usagePoolSummary,
  usagePaceLabel,
  usageRowDisplayWindow,
  usageRowLimits,
  usageRowResetNote,
  usageRowStaleNote,
  usageRowStatus,
  usageRowMessage,
  formatUsageNumber,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { paceOf, paceRemainingPercent, remainingPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { barColor, ResetCredits, usePaceMark } from "../../components/usage/UsageLimits";
import { Button } from "../../components/ui/button";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../../components/ui/collapsible";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { usePrimarySettings } from "../../hooks/useSettings";
import {
  formatDayAwareTimestamp,
  formatRelativeTimeLabel,
  formatUpcomingTimestamp,
} from "../../timestampFormat";

const PROVIDER_NAMES = { claudeAgent: "Claude", codex: "Codex", antigravity: "Gemini" };
export function usageProviderName(driver: string) {
  return driver === "http"
    ? "HTTP"
    : Object.hasOwn(PROVIDER_NAMES, driver)
      ? PROVIDER_NAMES[driver as keyof typeof PROVIDER_NAMES]
      : driver;
}
type SortMode = UsageAccountSortKey | "custom";
type DriverFilter = "all" | "claudeAgent" | "codex" | "antigravity";

function ReadingAge({ checkedAt }: { readonly checkedAt: string }) {
  const gt = useGT();
  const m = useMessages();
  const minute = useNowMinute();
  const age = formatRelativeTimeLabel(checkedAt, Date.parse(`${minute}:00Z`), m);
  return gt`Checked ${{ age }}`;
}

function CompactWindow({
  window,
  color,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m);
  const pace = paceOf(window, now);
  const [barRef, paceMark] = usePaceMark(timeLeft);
  const label = window.label;
  const summary =
    timeLeft === null
      ? resetsIn
        ? gt`${{ label }}: ${{ remaining }}% left, ${{ resetsIn }}`
        : gt`${{ label }}: ${{ remaining }}% left`
      : resetsIn
        ? gt`${{ label }}: ${{ remaining }}% left, ${{ timeLeft }}% of the window left, ${{ resetsIn }}`
        : gt`${{ label }}: ${{ remaining }}% left, ${{ timeLeft }}% of the window left`;
  const accessibilitySummary = pace
    ? gt`${{ summary }}, ${{ paceLabel: usagePaceLabel(pace, m) }}`
    : summary;
  return (
    <div className="space-y-0.5" role="img" aria-label={accessibilitySummary}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-3xs">
        <span className="text-muted-foreground">{window.label}</span>
        <div className="flex items-baseline gap-1.5 tabular-nums">
          <span className="font-medium text-foreground">{gt`${{ remaining }}% left`}</span>
          {resetsIn ? <span className="text-muted-foreground">{resetsIn}</span> : null}
        </div>
      </div>
      <div ref={barRef} className="relative h-1.5">
        <div className="h-full overflow-hidden rounded-full bg-muted" style={paceMark?.gap}>
          <div
            className="h-full rounded-full"
            style={{ width: `${remaining}%`, backgroundColor: color }}
          />
        </div>
        {paceMark ? (
          <span
            aria-hidden
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={paceMark.tick}
          />
        ) : null}
      </div>
      {pace ? <p className="text-3xs text-muted-foreground">{usagePaceLabel(pace, m)}</p> : null}
    </div>
  );
}

type Presentations = Parameters<typeof collectUsageAccountGroups>[0];

function AccountTableRow({
  row,
  presentations,
  now,
  compact,
}: {
  readonly row: UsageAccountRow;
  readonly presentations: Presentations;
  readonly now: number;
  readonly compact: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const clockMinute = useNowMinute();
  const rowNow = Math.max(now, Date.parse(`${clockMinute}:00Z`));
  const [expanded, setExpanded] = useState(false);
  const state = row.state;
  const shownStatus = usageRowStatus(row);
  const { message, fullError } = usageRowMessage(
    state,
    shownStatus !== null && shownStatus !== "off",
  );
  const email = row.driver === "antigravity" ? undefined : (state?.email ?? row.account?.email);
  const plan = row.account?.plan ?? state?.plan;
  const limits = usageRowLimits(row, rowNow);
  const status = usageRowStatus(row);
  const formatTime = (iso: string) =>
    formatDayAwareTimestamp(iso, timestampFormat, rowNow, undefined, m);
  const staleNote = usageRowStaleNote(row, limits.checkedAt, presentations, rowNow, formatTime, m);
  const resetNote = usageRowResetNote(limits, rowNow, formatTime, m);
  const statusLabel =
    status === "off"
      ? gt`Off`
      : status === "error"
        ? gt`Error`
        : status === "unavailable"
          ? gt`Unavailable`
          : status === "attention"
            ? gt`Needs attention`
            : null;
  const color = barColor(ProviderDriverKind.make(row.driver));
  const cooling = Boolean(state?.cooldownUntil && Date.parse(state.cooldownUntil) > rowNow);
  const badges = summarizeAccountCapabilities(
    {
      capabilities: state?.capabilities,
      keptForFable: state?.keptForFable,
    },
    m,
  );
  const allModels = state?.capabilities?.models ?? [];
  const hasDetails = Boolean(
    allModels.length > 0 ||
    state?.createdAt ||
    state?.creditBalance ||
    row.holders?.length ||
    (state && (state.success !== undefined || state.failed !== undefined)),
  );
  const hubProvider = hubProviderForDriver(ProviderDriverKind.make(row.driver));

  return (
    <article
      className={
        compact
          ? state?.disabled
            ? "px-3 py-2 opacity-60"
            : "px-3 py-2"
          : state?.disabled
            ? "rounded-xl border p-3 opacity-60"
            : "rounded-xl border p-3"
      }
    >
      <div className="grid gap-2 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1.3fr)_minmax(0,0.9fr)_auto] md:items-center md:gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-start gap-1.5">
            {hasDetails ? (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-expanded={expanded}
                aria-label={
                  expanded
                    ? gt`Hide details for ${{ account: email ?? row.name }}`
                    : gt`Show details for ${{ account: email ?? row.name }}`
                }
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? (
                  <ChevronDownIcon className="size-3" aria-hidden />
                ) : (
                  <ChevronRightIcon className="size-3" aria-hidden />
                )}
              </Button>
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="break-words text-xs font-medium [overflow-wrap:anywhere]">
                {email ?? row.name}
              </div>
              <div className="flex flex-wrap items-center gap-x-1.5 text-3xs text-muted-foreground">
                {plan ? <span>{plan}</span> : null}
                {row.secondaryLabel ? <span>{row.secondaryLabel}</span> : null}
                <span>{row.sourceLabel}</span>
              </div>
            </div>
          </div>
          {staleNote ? <p className="text-3xs text-warning">{staleNote}</p> : null}
        </div>

        <div className={staleNote ? "min-w-0 space-y-1.5 opacity-60" : "min-w-0 space-y-1.5"}>
          {limits.windows.map((window) => (
            <CompactWindow
              key={window.id}
              window={usageRowDisplayWindow(window, rowNow)}
              color={color}
              now={rowNow}
            />
          ))}
          {resetNote ? <p className="text-3xs text-muted-foreground">{resetNote}</p> : null}
          {limits.resetCredits && row.account?.redeem && !state?.disabled ? (
            <ResetCredits
              environmentId={row.account.redeem.environmentId}
              input={row.account.redeem.input}
              credits={limits.resetCredits}
              now={rowNow}
            />
          ) : null}
        </div>

        <div className="min-w-0 space-y-1 text-3xs">
          <div className="flex flex-wrap items-center gap-1">
            {state ? (
              <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground tabular-nums">
                {gt`P${{ priority: state.priority }}`}
              </span>
            ) : null}
            {badges.map((badge) => (
              <span
                key={badge.id}
                className={
                  badge.tone === "warning"
                    ? "rounded bg-warning/15 px-1.5 py-0.5 text-warning"
                    : badge.tone === "accent"
                      ? "rounded bg-primary/15 px-1.5 py-0.5 text-primary"
                      : "rounded bg-muted px-1.5 py-0.5 text-muted-foreground"
                }
              >
                {badge.label}
              </span>
            ))}
            {allModels.length > 0 ? (
              <span className="text-muted-foreground">
                {gt`${{ count: allModels.length }} models`}
              </span>
            ) : null}
          </div>
          {statusLabel ? (
            <p
              className={
                status === "off"
                  ? "text-muted-foreground"
                  : "break-words text-destructive [overflow-wrap:anywhere]"
              }
            >
              {status === "off" ? statusLabel : message || statusLabel}
            </p>
          ) : null}
          {cooling ? (
            <p className="text-destructive">
              {gt`Cooling down until ${{ time: formatUpcomingTimestamp(state!.cooldownUntil!, timestampFormat, rowNow, undefined, m) }}`}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 md:justify-end">
          {row.hub ? (
            <HubAccountsButton
              showButton={shownStatus !== null || cooling}
              environmentId={row.hub.environmentId}
              sourceId={row.hub.sourceId}
              {...(hubProvider ? { provider: hubProvider } : {})}
              label={gt`Manage`}
            />
          ) : null}
          {fullError ? (
            <Collapsible>
              <CollapsibleTrigger render={<Button size="micro" variant="ghost" />}>
                <T>Full error</T>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <pre className="py-2 text-xs select-text whitespace-pre-wrap break-words text-destructive [overflow-wrap:anywhere]">
                  {fullError}
                </pre>
              </CollapsiblePanel>
            </Collapsible>
          ) : null}
        </div>
      </div>

      {expanded && hasDetails ? (
        <div className="mt-2 space-y-1.5 border-t border-border/50 pt-2 text-3xs text-muted-foreground">
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            <span>
              <ReadingAge checkedAt={limits.checkedAt} />
            </span>
            {state?.createdAt ? (
              <span>{gt`Added ${{ time: formatTime(state.createdAt) }}`}</span>
            ) : null}
            {state?.creditBalance ? (
              <span>{gt`${{ balance: formatUsageNumber(state.creditBalance, locale) }} credits`}</span>
            ) : null}
            {state && (state.success !== undefined || state.failed !== undefined) ? (
              <span className="tabular-nums">
                {gt`${{ requests: formatUsageNumber((state.success ?? 0) + (state.failed ?? 0), locale) }} requests`}{" "}
                · {gt`${{ failures: formatUsageNumber(state.failed ?? 0, locale) }} failed`}
              </span>
            ) : null}
            {row.holders?.length ? (
              <span>
                {gt`Account on ${{ macs: row.holders.map((holder) => holder.label).join(", ") }}`}
              </span>
            ) : null}
          </div>
          {allModels.length > 0 ? (
            <p className="break-words font-mono text-3xs text-muted-foreground">
              {gt`Models: ${{ list: allModels.join(", ") }}`}
            </p>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

export function UsageAccountRows({
  presentations,
  now,
}: {
  readonly presentations: Presentations;
  readonly now: number;
}) {
  const {
    environmentId,
    order: savedOrder,
    canEdit,
    hasUsageHost,
  } = useAtomValue(usageAccountOrderAtom);
  const [pending, setPending] = useState<{
    environmentId: typeof environmentId;
    order: UsageAccountOrder;
    base: string;
  } | null>(null);
  const saved = JSON.stringify(savedOrder);
  // Any change to the saved order ends the optimistic view: ours echoed, or another writer won.
  const settled = pending !== null && saved !== pending.base;
  const order = pending?.environmentId === environmentId && !settled ? pending.order : savedOrder;
  if (pending && (pending.environmentId !== environmentId || settled)) setPending(null);
  const groups = collectUsageAccountGroups(presentations, now, order);
  const m = useMessages();
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [probeNotice, setProbeNotice] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const [sortMode, setSortMode] = useState<SortMode>(savedOrder.length > 0 ? "custom" : "priority");
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const [driverFilter, setDriverFilter] = useState<DriverFilter>("all");
  const [showHubsPanel, setShowHubsPanel] = useState(false);
  const [selectedHubEnvId, setSelectedHubEnvId] = useState<EnvironmentId | null>(null);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const listHubAccounts = useAtomCommand(usageSourceAtoms.accounts, { reportFailure: false });
  const runHubCommand = useAtomCommand(usageSourceAtoms.accountCommand, { reportFailure: false });

  const canManageHubsOn = (envId: EnvironmentId) =>
    readEnvironmentScope(envId, AuthProvidersManageScope) &&
    readEnvironmentScope(envId, AuthSettingsWriteScope);

  // Collect environments advertising hub management, preferring the primary environment first.
  const manageableEnvs = (() => {
    const list: { readonly environmentId: EnvironmentId; readonly label: string }[] = [];
    for (const [envId, presentation] of presentations) {
      const cfg = presentation.serverConfig as
        | { readonly mtalkHubRouting?: boolean; readonly mtalkHubAccounts?: boolean }
        | undefined;
      if (cfg?.mtalkHubRouting || cfg?.mtalkHubAccounts) {
        list.push({ environmentId: envId, label: presentation.entry.target.label });
      }
    }
    list.sort((left, right) => {
      const leftPrimary = Number(left.environmentId === primaryEnvironmentId);
      const rightPrimary = Number(right.environmentId === primaryEnvironmentId);
      if (leftPrimary !== rightPrimary) return rightPrimary - leftPrimary;
      const leftAuth = Number(canManageHubsOn(left.environmentId));
      const rightAuth = Number(canManageHubsOn(right.environmentId));
      if (leftAuth !== rightAuth) return rightAuth - leftAuth;
      return left.label.localeCompare(right.label);
    });
    return list;
  })();
  const manageableEnv =
    manageableEnvs.find((entry) => entry.environmentId === selectedHubEnvId) ??
    manageableEnvs[0] ??
    null;

  // Collect distinct connected CLIProxyAPI hubs directly from source snapshots so shared logins across hubs stay manageable.
  const connectedHubs = (() => {
    const map = new Map<
      string,
      {
        readonly environmentId: EnvironmentId;
        readonly sourceId: UsageLimitSourceId;
        readonly label: string;
        readonly drivers: Set<"claudeAgent" | "codex">;
      }
    >();
    for (const [envId, presentation] of presentations) {
      const sources = presentation.serverConfig?.usageLimitSources ?? [];
      for (const source of sources) {
        if (source.kind !== "cliproxy") continue;
        const drivers = new Set<"claudeAgent" | "codex">();
        for (const state of source.hubAccountStates ?? []) {
          if (state.driver === "claudeAgent" || state.driver === "codex") {
            drivers.add(state.driver);
          }
        }
        for (const account of source.accounts) {
          if (account.driver === "claudeAgent") {
            drivers.add("claudeAgent");
          } else if (account.driver === "codex") {
            drivers.add("codex");
          }
        }
        if (drivers.size === 0) continue;
        map.set(`${envId}:${source.id}`, {
          environmentId: envId,
          sourceId: source.id,
          label: source.label,
          drivers,
        });
      }
    }
    return [...map.values()];
  })();
  const probeableHubs = connectedHubs.filter((hub) => {
    const cfg = presentations.get(hub.environmentId)?.serverConfig as
      | { readonly mtalkHubCapabilityProbe?: boolean }
      | undefined;
    return supportsHubCapabilityProbe(cfg) && canManageHubsOn(hub.environmentId);
  });

  const save = async (next: UsageAccountOrder) => {
    if (!environmentId || !canEdit || saving.current) return;
    saving.current = true;
    setBusy(true);
    setPending({ environmentId, order: next, base: saved });
    setError(null);
    const result = await update({
      environmentId,
      input: { patch: { usageAccountOrder: next } },
    });
    const failure = usageCommandError(result, m);
    if (result._tag !== "Success") setPending(null);
    setError(failure);
    saving.current = false;
    setBusy(false);
  };
  const move = (rows: readonly UsageAccountRow[], from: number, to: number) =>
    void save(moveUsageAccountOrder(order, rows, from, to));

  const probeAllFeatures = async () => {
    if (probing || probeableHubs.length === 0) return;
    setProbing(true);
    setProbeNotice(null);
    setError(null);
    let checkedAccounts = 0;
    let failedAccounts = 0;
    let rpcErrors = 0;
    let lastError: string | null = null;
    for (const hub of probeableHubs) {
      const listed = await listHubAccounts({
        environmentId: hub.environmentId,
        input: { sourceId: hub.sourceId },
      });
      if (listed._tag !== "Success") {
        rpcErrors += 1;
        lastError = usageCommandError(listed, m);
        continue;
      }
      const probed = await runHubCommand({
        environmentId: hub.environmentId,
        input: {
          sourceId: hub.sourceId,
          hubRevision: listed.value.hubRevision,
          action: "probeCapabilities",
        },
      });
      if (probed._tag === "Success") {
        const summary = probed.value.probeSummary;
        if (summary) {
          checkedAccounts += summary.checked;
          failedAccounts += summary.failed;
        } else if (probed.value.message) {
          checkedAccounts += 1;
        }
      } else {
        rpcErrors += 1;
        lastError = usageCommandError(probed, m);
      }
    }
    setProbing(false);
    if (rpcErrors > 0) {
      setError(lastError ?? gt`Could not reach ${{ count: rpcErrors }} hub(s).`);
    }
    if (checkedAccounts === 0 && failedAccounts > 0) {
      if (rpcErrors === 0) {
        setError(gt`Could not check features for ${{ count: failedAccounts }} account(s).`);
      } else {
        setProbeNotice(gt`Could not check features for ${{ count: failedAccounts }} account(s).`);
      }
    } else if (checkedAccounts > 0 && failedAccounts > 0) {
      setProbeNotice(
        gt`Checked features for ${{ checked: checkedAccounts }} account(s); ${{ failed: failedAccounts }} failed.`,
      );
    } else if (checkedAccounts > 0) {
      setProbeNotice(gt`Checked features for ${{ checked: checkedAccounts }} account(s).`);
    } else if (rpcErrors === 0) {
      setProbeNotice(gt`No active Codex or Claude accounts to check.`);
    }
  };

  const sortLabels: Record<SortMode, string> = {
    priority: gt`Priority`,
    recent: gt`Recently added`,
    name: gt`Name`,
    usage: gt`Usage left`,
    reset: gt`Soonest reset`,
    status: gt`Status`,
    custom: gt`Manual order`,
  };
  const activeDriverFilter: DriverFilter =
    groups.length > 1 && groups.some((group) => group.driver === driverFilter)
      ? driverFilter
      : "all";
  const visibleGroups =
    activeDriverFilter === "all"
      ? groups
      : groups.filter((group) => group.driver === activeDriverFilter);
  const showToolbar = groups.length > 0 || manageableEnv !== null;

  return (
    <div className="space-y-4">
      {showToolbar ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {groups.length > 1 ? (
              <>
                <Button
                  size="xs"
                  variant={activeDriverFilter === "all" ? "secondary" : "ghost"}
                  onClick={() => setDriverFilter("all")}
                >
                  <T>All</T>
                </Button>
                {groups.map((group) => (
                  <Button
                    key={group.driver}
                    size="xs"
                    variant={activeDriverFilter === group.driver ? "secondary" : "ghost"}
                    onClick={() => setDriverFilter(group.driver)}
                  >
                    {PROVIDER_NAMES[group.driver]} ({group.rows.length})
                  </Button>
                ))}
              </>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {groups.some((group) => group.rows.length > 1) ? (
              <>
                <Select
                  value={sortMode}
                  onValueChange={(value) => {
                    if (
                      value === "priority" ||
                      value === "recent" ||
                      value === "name" ||
                      value === "usage" ||
                      value === "reset" ||
                      value === "status" ||
                      value === "custom"
                    ) {
                      setSortMode(value);
                      if (value !== "custom") {
                        setSortDir(defaultSortDirection(value));
                      }
                    }
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Sort accounts`}>
                    <SelectValue>{sortLabels[sortMode]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="priority">{sortLabels.priority}</SelectItem>
                    <SelectItem value="recent">{sortLabels.recent}</SelectItem>
                    <SelectItem value="name">{sortLabels.name}</SelectItem>
                    <SelectItem value="usage">{sortLabels.usage}</SelectItem>
                    <SelectItem value="reset">{sortLabels.reset}</SelectItem>
                    <SelectItem value="status">{sortLabels.status}</SelectItem>
                    <SelectItem value="custom">{sortLabels.custom}</SelectItem>
                  </SelectPopup>
                </Select>
                {sortMode !== "custom" ? (
                  <Button
                    size="icon-xs"
                    variant="outline"
                    aria-label={sortDir === "asc" ? gt`Sort ascending` : gt`Sort descending`}
                    onClick={() => setSortDir((prev) => (prev === "asc" ? "desc" : "asc"))}
                  >
                    {sortDir === "asc" ? (
                      <ArrowUpIcon className="size-3" aria-hidden />
                    ) : (
                      <ArrowDownIcon className="size-3" aria-hidden />
                    )}
                  </Button>
                ) : null}
              </>
            ) : null}
            {probeableHubs.length > 0 ? (
              <Button
                size="xs"
                variant="outline"
                disabled={probing}
                onClick={() => void probeAllFeatures()}
              >
                <ShieldCheckIcon className="size-3" aria-hidden />
                {probing ? <T>Checking…</T> : <T>Check features</T>}
              </Button>
            ) : null}
            {manageableEnv ? (
              <Button
                size="xs"
                variant={showHubsPanel ? "secondary" : "outline"}
                onClick={() => setShowHubsPanel((prev) => !prev)}
              >
                <SlidersHorizontalIcon className="size-3" aria-hidden />
                <T>Usage sources</T>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {showHubsPanel && manageableEnv ? (
        <div className="space-y-2">
          {manageableEnvs.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground">
                <T>Environment:</T>
              </span>
              {manageableEnvs.map((env) => (
                <Button
                  key={env.environmentId}
                  size="xs"
                  variant={
                    env.environmentId === manageableEnv.environmentId ? "secondary" : "ghost"
                  }
                  onClick={() => setSelectedHubEnvId(env.environmentId)}
                >
                  {env.label}
                </Button>
              ))}
            </div>
          ) : null}
          <UsageHubPanel
            key={manageableEnv.environmentId}
            environmentId={manageableEnv.environmentId}
            environmentLabel={manageableEnv.label}
          />
        </div>
      ) : null}

      {!hasUsageHost && !canEdit && sortMode === "custom" ? (
        <p className="text-xs text-muted-foreground">
          {gt`Choose a usage host in Settings to save an account order.`}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {probeNotice ? (
        <p role="status" className="text-xs text-muted-foreground">
          {probeNotice}
        </p>
      ) : null}

      {visibleGroups.map(({ driver, rows, totals }) => {
        const displayRows =
          sortMode === "custom" ? rows : sortUsageAccountRows(rows, sortMode, sortDir, now);
        const hubProvider = hubProviderForDriver(ProviderDriverKind.make(driver));
        const groupHubs =
          driver === "claudeAgent" || driver === "codex"
            ? connectedHubs.filter((hub) => hub.drivers.has(driver))
            : [];
        return (
          <section key={driver} className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                <h2 className="text-sm font-medium">{PROVIDER_NAMES[driver]}</h2>
                {totals.map((window) => (
                  <span
                    key={`${window.kind}:${window.id}`}
                    className="text-xs text-muted-foreground tabular-nums"
                  >
                    {usagePoolSummary(window, now, m)}
                  </span>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {hubProvider
                  ? groupHubs.map((groupHub) => (
                      <HubAccountsButton
                        key={`${groupHub.environmentId}:${groupHub.sourceId}`}
                        environmentId={groupHub.environmentId}
                        sourceId={groupHub.sourceId}
                        provider={hubProvider}
                        label={
                          groupHubs.length > 1
                            ? gt`Manage ${{ hub: groupHub.label }}`
                            : gt`Manage accounts`
                        }
                      />
                    ))
                  : null}
                {canEdit && sortMode === "custom" ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-disabled={busy || !order.some((entry) => entry.provider === driver)}
                    onClick={() => {
                      if (!busy && order.some((entry) => entry.provider === driver))
                        void save(order.filter((entry) => entry.provider !== driver));
                    }}
                  >
                    {gt`Reset order`}
                  </Button>
                ) : null}
              </div>
            </div>

            {sortMode === "custom" ? (
              <AccountOrderSection
                rows={displayRows}
                disabled={!canEdit || busy}
                onMove={(from, to) => move(displayRows, from, to)}
              >
                {displayRows.map((row, index) => (
                  <OrderedAccount
                    key={row.key}
                    row={row}
                    index={index}
                    count={displayRows.length}
                    canEdit={canEdit}
                    disabled={busy}
                    onMove={(from, to) => move(displayRows, from, to)}
                  >
                    <AccountTableRow
                      row={row}
                      presentations={presentations}
                      now={now}
                      compact={false}
                    />
                  </OrderedAccount>
                ))}
              </AccountOrderSection>
            ) : (
              <div className="divide-y rounded-xl border">
                <div className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,1.3fr)_minmax(0,0.9fr)_auto] items-center gap-3 bg-muted/30 px-3 py-1.5 text-3xs font-medium text-muted-foreground md:grid">
                  <span>
                    <T>Account</T>
                  </span>
                  <span>
                    <T>Usage</T>
                  </span>
                  <span>
                    <T>Priority & features</T>
                  </span>
                  <span className="text-right">
                    <T>Actions</T>
                  </span>
                </div>
                {displayRows.map((row) => (
                  <AccountTableRow
                    key={row.key}
                    row={row}
                    presentations={presentations}
                    now={now}
                    compact
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
