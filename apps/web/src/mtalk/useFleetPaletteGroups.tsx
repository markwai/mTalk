import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { fleetHitState } from "@t3tools/client-runtime/mtalk/fleet";
import type { FleetRepoEntry, FleetSearchMatch } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArchiveIcon,
  CloudOffIcon,
  DownloadIcon,
  LaptopIcon,
  MoonIcon,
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
import { fleetSearchRouteAtom, mtalkFleetEnvironment } from "./fleetState";

function formatSyncTime(iso: string | null): string {
  if (!iso) return "never";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const diffMin = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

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
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const route = useAtomValue(fleetSearchRouteAtom);
  const searchEnvironmentId = route.environmentId;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const navigate = useNavigate();
  const searchFleet = useAtomCommand(mtalkFleetEnvironment.searchCommand, { reportFailure: false });
  const listRepos = useAtomCommand(mtalkFleetEnvironment.listReposCommand, {
    reportFailure: false,
  });
  const ensureRepo = useAtomCommand(mtalkFleetEnvironment.ensureRepo, { reportFailure: false });

  const [matchesState, setMatchesState] = useState<{
    readonly query: string;
    readonly items: ReadonlyArray<FleetSearchMatch>;
  }>({ query: "", items: [] });
  const [repos, setRepos] = useState<ReadonlyArray<FleetRepoEntry>>([]);

  const trimmed = query.trim();
  const shouldSearch =
    enabled && searchEnvironmentId !== null && trimmed.length >= 2 && !trimmed.startsWith(">");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Fleet Repo Catalog over RPC when the palette opens
  useEffect(() => {
    if (!enabled || !searchEnvironmentId) return;
    let cancelled = false;
    void listRepos({ environmentId: searchEnvironmentId, input: {} })
      .then((res) => {
        if (!cancelled && res._tag === "Success") setRepos(res.value.repos);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [enabled, searchEnvironmentId, listRepos]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced RPC query to the search host's fleet index
  useEffect(() => {
    if (!shouldSearch || !searchEnvironmentId) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchFleet({
        environmentId: searchEnvironmentId,
        input: {
          query: trimmed,
          limit: 16,
          includeArchived: true,
          includeLocal: true,
        },
      })
        .then((res) => {
          if (!cancelled && res._tag === "Success") {
            setMatchesState({ query: trimmed, items: res.value.matches });
          }
        })
        .catch(() => {
          if (!cancelled) setMatchesState({ query: trimmed, items: [] });
        });
    }, 140);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [shouldSearch, searchEnvironmentId, trimmed, searchFleet]);

  if (!shouldSearch) {
    return [];
  }

  const matches = matchesState.query === trimmed ? matchesState.items : [];
  const groups: CommandPaletteGroup[] = [];

  const fleetMatches = matches.filter((m) => {
    const key = `thread:${m.environmentId}:${m.threadId}`;
    if (fleetHitState(m, presentations) !== "open" || m.archived || m.source === "tool")
      return true;
    return !existingThreadKeys.has(key);
  });

  const hostLabel = route.host?.label ?? route.host?.environmentId ?? "";
  const hostOfflineItem: CommandPaletteActionItem | null =
    route.hostStatus === "offline"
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

  if (fleetMatches.length > 0 || hostOfflineItem) {
    const items: CommandPaletteActionItem[] = fleetMatches.slice(0, 10).map((match) => {
      const syncedAgo = formatSyncTime(match.lastSyncedAt);
      const state = fleetHitState(match, presentations);
      const stateLabel =
        state === "asleep"
          ? gt`Asleep · synced ${{ syncedAgo }}`
          : state === "unconnected"
            ? gt`Not connected here · synced ${{ syncedAgo }}`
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
      label: gt`Other Macs, tools & archived`,
      items: hostOfflineItem ? [hostOfflineItem, ...items] : items,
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
