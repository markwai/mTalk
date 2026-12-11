import { Link } from "@tanstack/react-router";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, FleetListReposResult, FleetStatusResult } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import {
  DownloadIcon,
  FolderGit2Icon,
  HardDriveIcon,
  PlusIcon,
  RefreshCwIcon,
  UploadIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { toastManager } from "../components/ui/toast";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { FleetSearchHostSection } from "./FleetSearchHostSection";
import { fleetSearchRouteAtom, mtalkFleetEnvironment } from "./fleetState";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function FleetSettingsPanel() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const connectedEnvironments = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const activeEnvironmentId =
    (selectedEnvironmentId !== null &&
    connectedEnvironments.some((environment) => environment.environmentId === selectedEnvironmentId)
      ? selectedEnvironmentId
      : primaryEnvironmentId) ?? null;
  const activeEnvironment =
    connectedEnvironments.find(
      (environment) => environment.environmentId === activeEnvironmentId,
    ) ?? null;
  const route = useAtomValue(fleetSearchRouteAtom);
  const remoteHostId =
    route.hostStatus === "connected" && route.environmentId !== activeEnvironmentId
      ? route.environmentId
      : null;
  const fetchStatus = useAtomCommand(mtalkFleetEnvironment.statusCommand, { reportFailure: false });
  const fetchRepos = useAtomCommand(mtalkFleetEnvironment.listReposCommand, {
    reportFailure: false,
  });
  const updateConfig = useAtomCommand(mtalkFleetEnvironment.updateConfig, { reportFailure: false });
  const syncNow = useAtomCommand(mtalkFleetEnvironment.syncNow, { reportFailure: false });
  const upsertRepo = useAtomCommand(mtalkFleetEnvironment.upsertRepo, { reportFailure: false });
  const importReposJson = useAtomCommand(mtalkFleetEnvironment.importReposJson, {
    reportFailure: false,
  });
  const ensureRepo = useAtomCommand(mtalkFleetEnvironment.ensureRepo, { reportFailure: false });

  const [status, setStatus] = useState<FleetStatusResult | null>(null);
  const [statusLoad, setStatusLoad] = useState<{
    readonly environmentId: EnvironmentId;
    readonly ok: boolean;
  } | null>(null);
  const [repoList, setRepoList] = useState<FleetListReposResult | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cloningRepo, setCloningRepo] = useState<string | null>(null);

  const [maxMirrorMb, setMaxMirrorMb] = useState("100");
  const [defaultCloneRoot, setDefaultCloneRoot] = useState("~/mTalk");
  const [cloneRootEdited, setCloneRootEdited] = useState(false);
  const [syncIntervalSec, setSyncIntervalSec] = useState("60");

  const [newRepo, setNewRepo] = useState("");
  const [newRepoDir, setNewRepoDir] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState("");
  const [importMachineKey, setImportMachineKey] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Fleet status and catalog over RPC on mount and after mutations
  useEffect(() => {
    if (!activeEnvironmentId || refreshTick < 0) return;
    let cancelled = false;
    // This Mac lays its own entries over the search host's catalog, so an add, import or clone
    // here shows at once instead of after the host's next pull.
    void Promise.all([
      fetchStatus({ environmentId: activeEnvironmentId, input: {} }),
      fetchRepos({ environmentId: activeEnvironmentId, input: {} }),
    ])
      .then(([s, r]) => {
        if (cancelled) return;
        if (s._tag === "Success") {
          setStatus(s.value);
          setMaxMirrorMb(String(Math.round(s.value.config.maxMirrorBytes / (1024 * 1024))));
          setDefaultCloneRoot(s.value.config.defaultCloneRoot);
          setCloneRootEdited(false);
          setSyncIntervalSec(String(s.value.config.syncIntervalSeconds));
          setStatusLoad({ environmentId: activeEnvironmentId, ok: true });
        } else {
          setStatus(null);
          setDefaultCloneRoot("");
          setCloneRootEdited(false);
          setStatusLoad({ environmentId: activeEnvironmentId, ok: false });
        }
        if (r._tag === "Success") setRepoList(r.value);
      })
      .catch(() => {
        if (!cancelled) {
          setStatus(null);
          setDefaultCloneRoot("");
          setCloneRootEdited(false);
          setStatusLoad({ environmentId: activeEnvironmentId, ok: false });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeEnvironmentId, fetchStatus, fetchRepos, refreshTick]);

  const triggerRefresh = () => setRefreshTick((tick) => tick + 1);

  if (!activeEnvironmentId) return null;
  const statusReady = statusLoad?.environmentId === activeEnvironmentId && statusLoad.ok;
  const configDisabled = !statusReady;
  const isSearchHost = statusReady && status?.isSearchHost === true;
  const rawBaseDir = activeEnvironment?.serverConfig?.settings.addProjectBaseDirectory.trim() ?? "";
  const inheritedCloneRoot =
    rawBaseDir.length === 0
      ? "~/mTalk"
      : rawBaseDir.startsWith("~") ||
          rawBaseDir.startsWith("/") ||
          rawBaseDir.startsWith(".") ||
          /^[A-Za-z]:[\\/]/.test(rawBaseDir)
        ? rawBaseDir
        : `~/${rawBaseDir}`;

  const showSaveError = (err: unknown) =>
    toastManager.add({
      type: "error",
      title: gt`Failed to save fleet settings`,
      description: err instanceof Error ? err.message : String(err),
    });

  const handleSaveConfig = async () => {
    setSaving(true);
    try {
      const mb = Math.max(5, Number.parseInt(maxMirrorMb, 10) || 100);
      const interval = Math.max(15, Number.parseInt(syncIntervalSec, 10) || 60);
      const res = await updateConfig({
        environmentId: activeEnvironmentId,
        input: {
          ...(cloneRootEdited ? { defaultCloneRoot: defaultCloneRoot.trim() || null } : {}),
          ...(isSearchHost
            ? { maxMirrorBytes: mb * 1024 * 1024, syncIntervalSeconds: interval }
            : {}),
        },
      });
      if (res._tag === "Failure") {
        showSaveError(squashAtomCommandFailure(res));
      } else {
        toastManager.add({ type: "success", title: gt`Fleet settings saved` });
        triggerRefresh();
      }
    } catch (err) {
      showSaveError(err);
    }
    setSaving(false);
  };

  const handleResetCloneRoot = async () => {
    setSaving(true);
    try {
      const res = await updateConfig({
        environmentId: activeEnvironmentId,
        input: { defaultCloneRoot: null },
      });
      if (res._tag === "Failure") {
        showSaveError(squashAtomCommandFailure(res));
      } else {
        toastManager.add({ type: "success", title: gt`Clone folder reset to default` });
        triggerRefresh();
      }
    } catch (err) {
      showSaveError(err);
    }
    setSaving(false);
  };

  const handleSyncNow = async () => {
    setSyncing(true);
    try {
      const [res, hostRes] = await Promise.all([
        syncNow({ environmentId: activeEnvironmentId, input: {} }),
        remoteHostId ? syncNow({ environmentId: remoteHostId, input: {} }) : null,
      ]);
      const hostLabel = route.host?.label ?? route.host?.environmentId ?? "";
      if (res._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Fleet sync failed`,
          description: gt`This Mac could not update its index.`,
        });
      } else if (route.hostStatus === "offline" || (hostRes && hostRes._tag !== "Success")) {
        // Only the search host pulls other Macs; without it nothing else was synced.
        toastManager.add({
          type: "warning",
          title: gt`Search host ${{ host: hostLabel }} did not sync`,
          description: gt`${{ threads: res.value.indexedLocalThreads }} local threads updated. Other Macs sync once the search host is connected.`,
        });
      } else {
        const synced = hostRes?._tag === "Success" ? hostRes.value : res.value;
        toastManager.add({
          type: synced.failedPeers > 0 ? "warning" : "success",
          title: gt`Fleet index synced`,
          description:
            synced.failedPeers > 0
              ? gt`${{ threads: res.value.indexedLocalThreads }} local threads updated · ${{ peers: synced.syncedPeers }} peers synced · ${{ failed: synced.failedPeers }} unreachable`
              : gt`${{ threads: res.value.indexedLocalThreads }} local threads updated · ${{ peers: synced.syncedPeers }} peers synced`,
        });
      }
      triggerRefresh();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Fleet sync failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setSyncing(false);
  };

  const handleAddRepo = async () => {
    const repo = newRepo.trim();
    if (!repo) return;
    try {
      await upsertRepo({
        environmentId: activeEnvironmentId,
        input: {
          repository: repo,
          ...(newRepoDir.trim() ? { dir: newRepoDir.trim() } : {}),
        },
      });
      setNewRepo("");
      setNewRepoDir("");
      toastManager.add({
        type: "success",
        title: gt`Added ${{ repo }} to Fleet Repo Catalog`,
      });
      triggerRefresh();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Could not add repository`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleImportJson = async () => {
    if (!importText.trim()) return;
    try {
      const res = await importReposJson({
        environmentId: activeEnvironmentId,
        input: {
          jsonText: importText,
          ...(importMachineKey.trim() ? { machineKey: importMachineKey.trim() } : {}),
        },
      });
      if (res._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Imported ${{ count: res.value.importedCount }} repositories`,
          description: gt`Clone root: ${{ root: res.value.defaultCloneRoot }}`,
        });
      }
      setShowImport(false);
      setImportText("");
      triggerRefresh();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Import failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleCloneRepo = async (repository: string, remoteUrl: string | null, title: string) => {
    setCloningRepo(repository);
    try {
      const res = await ensureRepo({
        environmentId: activeEnvironmentId,
        input: {
          repository,
          ...(remoteUrl ? { remoteUrl } : {}),
          title,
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
      }
      triggerRefresh();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Failed to clone ${{ repository }}`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setCloningRepo(null);
  };

  return (
    <div className="space-y-6 border-t border-border/60 pt-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-foreground">
            <T>Fleet Search &amp; Repo Catalog</T>
          </h3>
          <p className="text-xs text-muted-foreground">
            <T>
              Each Mac indexes its own threads, tool calls, and archived chats. The search host also
              mirrors the other Macs so they can be found while asleep, and keeps a shared repo
              catalog for one-click clone.
            </T>
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={syncing} onClick={() => void handleSyncNow()}>
          <RefreshCwIcon className={`mr-1.5 size-3.5 ${syncing ? "animate-spin" : ""}`} />
          {syncing ? gt`Syncing…` : gt`Sync Now`}
        </Button>
      </div>

      <FleetSearchHostSection refreshTick={refreshTick} />

      {/* Config Card */}
      <div className="space-y-4 rounded-lg border border-border/70 bg-card/40 p-4">
        {connectedEnvironments.length > 1 ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              <T>Machine</T>
            </span>
            <Select
              value={activeEnvironmentId}
              onValueChange={(value) => {
                if (value) {
                  setSelectedEnvironmentId(value as EnvironmentId);
                  setCloneRootEdited(false);
                }
              }}
            >
              <SelectTrigger size="sm" className="w-56" aria-label={gt`Machine`}>
                <SelectValue>
                  {activeEnvironment?.entry.target.label ?? activeEnvironmentId}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {connectedEnvironments.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.entry.target.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1 text-xs">
            <label
              htmlFor="fleet-default-clone-root"
              className="block font-medium text-muted-foreground"
            >
              <T>Default Clone Root</T>
            </label>
            <div className="flex items-center gap-1.5">
              <Input
                id="fleet-default-clone-root"
                aria-describedby="fleet-default-clone-root-hint"
                size="sm"
                disabled={configDisabled}
                value={statusReady ? defaultCloneRoot : ""}
                onChange={(e) => {
                  setDefaultCloneRoot(e.target.value);
                  setCloneRootEdited(true);
                }}
                placeholder={inheritedCloneRoot}
              />
              {statusReady && defaultCloneRoot.trim() !== inheritedCloneRoot ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => void handleResetCloneRoot()}
                >
                  <T>Reset</T>
                </Button>
              ) : null}
            </div>
            <span
              id="fleet-default-clone-root-hint"
              className="block text-2xs text-muted-foreground"
            >
              {gt`Auto-cloned repos on handoff land here (defaults to ${{ path: inheritedCloneRoot }}).`}
            </span>
          </div>
          {isSearchHost ? (
            <>
              <label className="space-y-1 text-xs">
                <span className="font-medium text-muted-foreground">
                  <T>Index Cap (MB)</T>
                </span>
                <Input
                  size="sm"
                  type="number"
                  min={5}
                  value={maxMirrorMb}
                  onChange={(e) => setMaxMirrorMb(e.target.value)}
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="font-medium text-muted-foreground">
                  <T>Sync Interval (s)</T>
                </span>
                <Input
                  size="sm"
                  type="number"
                  min={15}
                  value={syncIntervalSec}
                  onChange={(e) => setSyncIntervalSec(e.target.value)}
                />
              </label>
            </>
          ) : null}
        </div>
        {isSearchHost ? null : (
          <p className="text-2xs text-muted-foreground">
            {route.host ? (
              <T>
                The mirror cap and sync interval are set on the search host,{" "}
                <Var>{route.host.label ?? route.host.environmentId}</Var>.
              </T>
            ) : (
              <T>The mirror cap and sync interval apply once this Mac is the search host.</T>
            )}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <HardDriveIcon className="size-3.5" />
            {status ? (
              <span>
                {gt`Index size: ${{ size: formatBytes(status.dbBytes) }} · ${{ threads: status.totalThreads }} threads · ${{ items: status.totalItems }} items · ${{ repos: status.totalRepos }} repos`}
              </span>
            ) : (
              <span>
                <T>Loading fleet status…</T>
              </span>
            )}
          </div>
          <Button
            size="sm"
            disabled={saving || configDisabled}
            onClick={() => void handleSaveConfig()}
          >
            {saving ? gt`Saving…` : gt`Save Fleet Config`}
          </Button>
        </div>
      </div>

      {/* Fleet Repo Catalog */}
      <div className="space-y-3 rounded-lg border border-border/70 bg-card/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <FolderGit2Icon className="size-3.5" />
            <T>Fleet Repo Catalog</T>
          </div>
          <Button size="sm" variant="outline" onClick={() => setShowImport((prev) => !prev)}>
            <UploadIcon className="mr-1.5 size-3.5" />
            <T>Import repos.json</T>
          </Button>
        </div>

        <div>
          <Button
            size="sm"
            variant="link"
            render={
              <Link
                to="/settings/projects"
                hash="projects-missing"
                search={{ project: undefined, machine: undefined, checkout: undefined }}
              />
            }
          >
            <T>See which machines have each project</T>
          </Button>
        </div>

        {showImport ? (
          <div className="space-y-2 rounded-md border border-border/60 bg-background/60 p-3">
            <p className="text-xs text-muted-foreground">
              <T>Paste a repos.json manifest containing roots and repos.</T>
            </p>
            <Input
              size="sm"
              placeholder={gt`Optional machine key in roots`}
              value={importMachineKey}
              onChange={(e) => setImportMachineKey(e.target.value)}
            />
            <textarea
              className="min-h-24 w-full rounded-md border border-input bg-background p-2 font-mono text-xs text-foreground"
              placeholder={gt`{"roots": {"mac": "~/mTalk"}, "repos": [{"repo": "owner/repo"}]}`}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
            />
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setShowImport(false)}>
                <T>Cancel</T>
              </Button>
              <Button size="sm" onClick={() => void handleImportJson()}>
                <T>Import Catalog</T>
              </Button>
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <div className="min-w-48 flex-1">
            <Input
              size="sm"
              placeholder={gt`owner/repo`}
              value={newRepo}
              onChange={(e) => setNewRepo(e.target.value)}
            />
          </div>
          <div className="w-40">
            <Input
              size="sm"
              placeholder={gt`Optional dir override`}
              value={newRepoDir}
              onChange={(e) => setNewRepoDir(e.target.value)}
            />
          </div>
          <Button size="sm" variant="outline" onClick={() => void handleAddRepo()}>
            <PlusIcon className="mr-1 size-3.5" />
            <T>Add Repo</T>
          </Button>
        </div>

        <div className="divide-y divide-border/50">
          {repoList && repoList.repos.length > 0 ? (
            repoList.repos.map((repo) => {
              const isLocal = repo.presentOn.some((p) => p.environmentId === activeEnvironmentId);
              const machines = repo.presentOn.map((p) => p.machineLabel).join(", ");
              return (
                <div
                  key={repo.repository}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                >
                  <div className="space-y-0.5">
                    <div className="font-mono font-medium text-foreground">{repo.repository}</div>
                    <div className="text-2xs text-muted-foreground">
                      {machines
                        ? gt`Present on: ${{ machines }}`
                        : gt`Not cloned on any indexed Mac yet`}
                      {repo.path ? ` · ${repo.path}` : repo.dir ? ` · ${repo.dir}` : ""}
                    </div>
                  </div>
                  {isLocal ? (
                    <span className="rounded bg-success/15 px-2 py-0.5 text-2xs font-medium text-success">
                      <T>Cloned here</T>
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={cloningRepo === repo.repository}
                      onClick={() =>
                        void handleCloneRepo(repo.repository, repo.remoteUrl, repo.title)
                      }
                    >
                      <DownloadIcon className="mr-1 size-3" />
                      {cloningRepo === repo.repository ? gt`Cloning…` : gt`Clone here`}
                    </Button>
                  )}
                </div>
              );
            })
          ) : (
            <p className="py-2 text-xs text-muted-foreground">
              <T>
                No catalog repositories yet. Click Sync Now to index local git projects or import
                repos.json.
              </T>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
