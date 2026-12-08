import { useAtomValue } from "@effect/atom-react";
import { useClientSettings } from "../hooks/useSettings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { fleetHitState } from "@t3tools/client-runtime/mtalk/fleet";
import type { FleetRepoEntry } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  CloudOffIcon,
  DownloadIcon,
  HistoryIcon,
  LaptopIcon,
  MoonIcon,
  RefreshCwIcon,
  TerminalIcon,
  UnplugIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
} from "../components/CommandPalette.logic";
import { toastManager } from "../components/ui/toast";
import { usePrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { formatRelativeTimeLabel } from "../timestampFormat";
import { mtalkFleetEnvironment } from "./fleetState";
import { useFleetSearch } from "./useFleetSearch";

/**
 * Fork-only palette groups: `Other Macs` hits from the search host (or this device's Mac, saying
 * the host is offline), and repos from other Macs not yet cloned here.
 */
export function useFleetPaletteGroups(input: {
  readonly query: string;
  readonly existingThreadKeys: ReadonlySet<string>;
  readonly enabled: boolean;
}): ReadonlyArray<CommandPaletteGroup> {
  const { query, existingThreadKeys, enabled } = input;
  const workstreamsEnabled = useClientSettings((s) => s.workstreamsEnabled);
  const gt = useGT();
  const messages = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const fleet = useFleetSearch({ query, enabled, limit: 16 });
  const { matches } = fleet;
  const trimmed = fleet.query;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const navigate = useNavigate();
  const listRepos = useAtomCommand(mtalkFleetEnvironment.listReposCommand, {
    reportFailure: false,
  });
  const ensureRepo = useAtomCommand(mtalkFleetEnvironment.ensureRepo, { reportFailure: false });
  const [repos, setRepos] = useState<ReadonlyArray<FleetRepoEntry>>([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Fleet Repo Catalog over RPC when the palette opens
  useEffect(() => {
    if (!enabled || !primaryEnvironmentId) return;
    let cancelled = false;
    void listRepos({ environmentId: primaryEnvironmentId, input: {} })
      .then((res) => {
        if (!cancelled && res._tag === "Success") setRepos(res.value.repos);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [enabled, primaryEnvironmentId, listRepos]);

  if (!fleet.shouldSearch) {
    return [];
  }

  const groups: CommandPaletteGroup[] = [];

  const fleetMatches = matches.filter((m) => {
    if (workstreamsEnabled && m.workstreamLead) return false;
    const key = `thread:${m.environmentId}:${m.threadId}`;
    if (fleetHitState(m, presentations) !== "open" || m.archived || m.source === "tool")
      return true;
    return !existingThreadKeys.has(key);
  });

  const { hostLabel } = fleet;
  const reachSince = fleet.mirrorReachAt
    ? new Date(fleet.mirrorReachAt).toLocaleDateString()
    : null;
  const hostOfflineItem: CommandPaletteActionItem | null = fleet.hostOffline
    ? {
        kind: "action",
        value: "mtalk-fleet-search-host-offline",
        title: gt`Search host ${{ host: hostLabel }} is not connected`,
        searchTitle: trimmed,
        searchTerms: [trimmed],
        description: gt`Showing only this Mac's index. Asleep Macs appear once the search host is reachable.`,
        icon: <CloudOffIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          toastManager.add({
            type: "info",
            title: gt`Search host ${{ host: hostLabel }} is not connected`,
            description: gt`Connect it in Settings → Environments, or choose another search host there.`,
          });
        },
      }
    : null;

  // With no hits, still say how far back the mirror reaches: older rows may have been evicted.
  const noHitsItem: CommandPaletteActionItem | null =
    fleetMatches.length === 0 && !hostOfflineItem && reachSince
      ? {
          kind: "action",
          value: "mtalk-fleet-no-hits",
          title: gt`No matches on other Macs`,
          searchTitle: trimmed,
          searchTerms: [trimmed],
          description: gt`Asleep Macs are mirrored back to ${{ since: reachSince }}; older threads may not be found.`,
          icon: <HistoryIcon className={ITEM_ICON_CLASS} />,
          run: async () => {},
        }
      : null;

  if (fleetMatches.length > 0 || hostOfflineItem || noHitsItem) {
    const items: CommandPaletteActionItem[] = fleetMatches.slice(0, 10).map((match) => {
      const syncedAgo = match.lastSyncedAt
        ? formatRelativeTimeLabel(match.lastSyncedAt, undefined, messages)
        : gt`never`;
      const state = fleetHitState(match, presentations);
      const stateLabel =
        state === "asleep"
          ? gt`Asleep · synced ${{ syncedAgo }}`
          : state === "unconnected"
            ? gt`Not connected here · synced ${{ syncedAgo }}`
            : state === "reconnecting"
              ? gt`Reconnecting · synced ${{ syncedAgo }}`
              : null;
      const metaParts = [
        match.machineLabel,
        match.projectTitle,
        match.source === "tool" ? gt`tool` : null,
        match.archived ? gt`archived` : null,
        stateLabel,
      ].filter(Boolean);

      return {
        kind: "action",
        value: `mtalk-fleet:${match.environmentId}:${match.threadId}:${match.source}`,
        ...(match.source === "title"
          ? { threadRef: scopeThreadRef(match.environmentId, match.threadId) }
          : {}),
        title: match.title,
        searchTitle: `${match.title} ${match.snippet} ${match.machineLabel} ${match.projectTitle}`,
        searchTerms: [trimmed, match.title, match.machineLabel, match.projectTitle, match.snippet],
        description: (
          <span className="flex flex-col gap-0.5">
            <span className="truncate text-xs text-muted-foreground">{metaParts.join(" · ")}</span>
            {match.snippet ? (
              <span className="line-clamp-2 text-xs text-foreground/80">{match.snippet}</span>
            ) : null}
          </span>
        ),
        icon:
          state === "asleep" ? (
            <MoonIcon className={ITEM_ICON_CLASS} />
          ) : state === "reconnecting" ? (
            <RefreshCwIcon className={ITEM_ICON_CLASS} />
          ) : state === "unconnected" ? (
            <UnplugIcon className={ITEM_ICON_CLASS} />
          ) : match.source === "tool" ? (
            <TerminalIcon className={ITEM_ICON_CLASS} />
          ) : match.archived ? (
            <ArchiveIcon className={ITEM_ICON_CLASS} />
          ) : (
            <LaptopIcon className={ITEM_ICON_CLASS} />
          ),
        run: async () => {
          if (state === "asleep") {
            toastManager.add({
              type: "info",
              title: gt`${{ machine: match.machineLabel }} is asleep (synced ${{ syncedAgo }})`,
              description: gt`The thread opens once that Mac wakes. ${{ title: match.title }}: ${{ snippet: match.snippet }}`,
            });
            return;
          }
          if (state === "reconnecting") {
            toastManager.add({
              type: "info",
              title: gt`Reconnecting to ${{ machine: match.machineLabel }}`,
              description: gt`Try again once it reconnects. ${{ title: match.title }}: ${{ snippet: match.snippet }}`,
            });
            return;
          }
          if (state === "unconnected") {
            toastManager.add({
              type: "info",
              title: gt`${{ machine: match.machineLabel }} is not connected from this device`,
              description: gt`Connect it in Settings → Environments to open this thread. ${{ title: match.title }}: ${{ snippet: match.snippet }}`,
            });
            return;
          }
          await navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(match.environmentId, match.threadId)),
          });
        },
      };
    });

    groups.push({
      value: "mtalk-fleet-mirror",
      label: reachSince
        ? gt`Other Macs, tools & archived · mirrored back to ${{ since: reachSince }}`
        : gt`Other Macs, tools & archived`,
      items: [
        ...(hostOfflineItem ? [hostOfflineItem] : []),
        ...(noHitsItem ? [noHitsItem] : []),
        ...items,
      ],
    });
  }

  const needle = trimmed.toLowerCase();
  const missingRepos = repos.filter((repo) => {
    if (repo.skip) return false;
    const isLocal = repo.presentOn.some((p) => p.environmentId === primaryEnvironmentId);
    if (isLocal) return false;
    return (
      repo.repository.toLowerCase().includes(needle) || repo.title.toLowerCase().includes(needle)
    );
  });

  if (missingRepos.length > 0 && primaryEnvironmentId) {
    const repoItems: CommandPaletteActionItem[] = missingRepos.slice(0, 5).map((repo) => {
      const machines = repo.presentOn.map((p) => p.machineLabel).join(", ");
      return {
        kind: "action",
        value: `mtalk-fleet-repo:${repo.repository}`,
        title: gt`Clone ${{ repository: repo.repository }}`,
        searchTitle: `${repo.repository} ${repo.title}`,
        searchTerms: [trimmed, repo.repository, repo.title],
        description: machines
          ? gt`Not on this Mac yet (on ${{ machines }}) · Clone & register`
          : gt`Not on this Mac yet · Clone from Fleet Repo Catalog`,
        icon: <DownloadIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          toastManager.add({
            type: "info",
            title: gt`Cloning ${{ repository: repo.repository }}…`,
            description: gt`Cloning into your configured Fleet clone root.`,
          });
          try {
            const res = await ensureRepo({
              environmentId: primaryEnvironmentId,
              input: {
                repository: repo.repository,
                ...(repo.remoteUrl ? { remoteUrl: repo.remoteUrl } : {}),
                title: repo.title,
              },
            });
            if (res._tag === "Success") {
              toastManager.add({
                type: "success",
                title:
                  res.value.status === "cloned"
                    ? gt`Cloned ${{ repository: res.value.repository }}`
                    : gt`Registered ${{ repository: res.value.repository }}`,
                description: res.value.workspaceRoot,
              });
            } else {
              toastManager.add({
                type: "error",
                title: gt`Failed to clone ${{ repository: repo.repository }}`,
                description: gt`Check git credentials and destination path.`,
              });
            }
          } catch (err) {
            toastManager.add({
              type: "error",
              title: gt`Failed to clone ${{ repository: repo.repository }}`,
              description: err instanceof Error ? err.message : String(err),
            });
          }
        },
      };
    });

    groups.push({
      value: "mtalk-fleet-repos",
      label: gt`Clone from Fleet Repo Catalog`,
      items: repoItems,
    });
  }

  return groups;
}
