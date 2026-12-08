import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { fleetHitState, showFleetSearchSection } from "@t3tools/client-runtime/mtalk/fleet";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT, useMessages } from "gt-react";
import { CloudOffIcon, MoonIcon, RefreshCwIcon, TerminalIcon, UnplugIcon } from "lucide-react";

import { toastManager } from "../components/ui/toast";
import { environmentPresentations } from "../state/presentation";
import { buildThreadRouteParams } from "../threadRoutes";
import { formatRelativeTimeLabel } from "../timestampFormat";
import { useFleetSearch } from "./useFleetSearch";

/**
 * Sidebar search hits the sidebar itself cannot list: threads on asleep or unpaired Macs from the
 * search host, plus tool calls and archived threads, and whether the search host is offline.
 */
export function FleetSidebarResults(props: {
  readonly query: string;
  readonly shownThreadKeys: ReadonlySet<string>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const fleet = useFleetSearch({ query: props.query, enabled: true, limit: 12 });
  const hits = fleet.matches.filter((match) => {
    if (fleetHitState(match, presentations) !== "open") return true;
    if (match.archived || match.source === "tool") return true;
    return !props.shownThreadKeys.has(`${match.environmentId}:${match.threadId}`);
  });
  if (
    !fleet.shouldSearch ||
    !showFleetSearchSection({
      query: fleet.query,
      hitCount: hits.length,
      hostOffline: fleet.hostOffline,
      mirrorReachAt: fleet.mirrorReachAt,
    })
  ) {
    return null;
  }
  const reachSince = fleet.mirrorReachAt
    ? new Date(fleet.mirrorReachAt).toLocaleDateString()
    : null;
  const heading = gt`Other Macs, tools & archived`;

  return (
    <section aria-label={heading} className="mt-3 flex flex-col gap-1 px-2">
      <div className="text-2xs font-semibold uppercase tracking-wide text-sidebar-muted-foreground">
        {heading}
      </div>
      {fleet.hostOffline ? (
        <p role="status" className="flex items-start gap-1.5 text-2xs text-warning">
          <CloudOffIcon className="mt-0.5 size-3 shrink-0" />
          <T>
            Search host <Var>{fleet.hostLabel}</Var> is not connected. Showing only this Mac&apos;s
            index.
          </T>
        </p>
      ) : reachSince ? (
        <p className="text-2xs text-sidebar-muted-foreground">
          <T>
            Asleep Macs are mirrored back to <Var>{reachSince}</Var>.
          </T>
        </p>
      ) : null}
      <ul className="flex flex-col gap-px">
        {hits.map((match) => {
          const state = fleetHitState(match, presentations);
          const syncedAgo = match.lastSyncedAt
            ? formatRelativeTimeLabel(match.lastSyncedAt, undefined, messages)
            : gt`never`;
          const stateLabel =
            state === "asleep"
              ? gt`${{ machine: match.machineLabel }} · asleep, synced ${{ syncedAgo }}`
              : state === "unconnected"
                ? gt`${{ machine: match.machineLabel }} · not connected here`
                : state === "reconnecting"
                  ? gt`${{ machine: match.machineLabel }} · reconnecting`
                  : match.machineLabel;
          const open = () => {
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
            if (state === "reconnecting") {
              toastManager.add({
                type: "info",
                title: gt`Reconnecting to ${{ machine: match.machineLabel }}`,
                description: gt`Try again once it reconnects. ${{ title: match.title }}: ${{ snippet: match.snippet }}`,
              });
              return;
            }
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(scopeThreadRef(match.environmentId, match.threadId)),
            });
          };
          const Icon =
            state === "asleep"
              ? MoonIcon
              : state === "unconnected"
                ? UnplugIcon
                : state === "reconnecting"
                  ? RefreshCwIcon
                  : TerminalIcon;
          return (
            <li key={`${match.environmentId}:${match.threadId}:${match.source}`}>
              <button
                type="button"
                onClick={open}
                className="flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-sidebar-row-hover"
              >
                <span className="flex items-center gap-1.5 text-xs text-sidebar-foreground">
                  {state === "open" && match.source !== "tool" ? null : (
                    <Icon className="size-3 shrink-0 text-sidebar-muted-foreground" />
                  )}
                  <span className="truncate">{match.title}</span>
                </span>
                <span className="truncate text-2xs text-sidebar-muted-foreground">
                  {stateLabel}
                </span>
                {match.snippet ? (
                  <span className="line-clamp-2 text-2xs text-sidebar-muted-foreground">
                    {match.snippet}
                  </span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
