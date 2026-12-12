import { Link } from "@tanstack/react-router";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, FleetListReposResult, FleetStatusResult } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import { DownloadIcon, HardDriveIcon, PlusIcon, RefreshCwIcon, UploadIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { SettingsSection } from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import {
  useRememberSettingsTarget,
  useSettingsTarget,
} from "../components/settings/settingsResume";
import { ITEM_ROW_CLASSNAME } from "../components/settings/itemRows";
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

function catalogResult<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

export function FleetSettingsPanel() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const connectedEnvironments = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const rememberedMachine = useSettingsTarget("machine");
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState(rememberedMachine ?? null);
  const activeEnvironmentId =
    (selectedEnvironmentId !== null &&
    connectedEnvironments.some((environment) => environment.environmentId === selectedEnvironmentId)
      ? selectedEnvironmentId
      : primaryEnvironmentId) ?? null;
  useRememberSettingsTarget("machine", activeEnvironmentId);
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

  const [snapshot, setSnapshot] = useState<{
    environmentId: EnvironmentId;
    status: FleetStatusResult | null;
    catalog: FleetListReposResult | null;
  } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cloningRepo, setCloningRepo] = useState<string | null>(null);

  const [maxMirrorMb, setMaxMirrorMb] = useState("100");
  const [defaultCloneRoot, setDefaultCloneRoot] = useState("~/mTalk");
  const [cloneRootEdited, setCloneRootEdited] = useState(false);
  const [syncIntervalSec, setSyncIntervalSec] = useState("60");

  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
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
      .then(([statusResult, repoResult]) => {
        if (cancelled) return;
        const status = statusResult._tag === "Success" ? statusResult.value : null;
        setSnapshot({
          environmentId: activeEnvironmentId,
          status,
          catalog: repoResult._tag === "Success" ? repoResult.value : null,
        });
        if (status) {
          setMaxMirrorMb(String(Math.round(status.config.maxMirrorBytes / (1024 * 1024))));
          setDefaultCloneRoot(status.config.defaultCloneRoot);
          setCloneRootEdited(false);
          setSyncIntervalSec(String(status.config.syncIntervalSeconds));
        }
      })
      .catch(() => {
        if (!cancelled)
          setSnapshot({ environmentId: activeEnvironmentId, status: null, catalog: null });
      });
    return () => {
      cancelled = true;
    };
  }, [activeEnvironmentId, fetchStatus, fetchRepos, refreshTick]);

  const triggerRefresh = () => setRefreshTick((tick) => tick + 1);

  if (!activeEnvironmentId) return null;
  const current = snapshot?.environmentId === activeEnvironmentId ? snapshot : null;
  const status = current?.status;
  const repoList = current?.catalog;
  const statusReady = status != null;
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
    if (!repo || adding) return;
    setAdding(true);
    try {
      const res = await upsertRepo({
        environmentId: activeEnvironmentId,
        input: {
          repository: repo,
          ...(newRepoDir.trim() ? { dir: newRepoDir.trim() } : {}),
        },
      });
      catalogResult(res);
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
    setAdding(false);
  };

  const handleImportJson = async () => {
    if (!importText.trim() || importing) return;
    setImporting(true);
    try {
      const res = await importReposJson({
        environmentId: activeEnvironmentId,
        input: {
          jsonText: importText,
          ...(importMachineKey.trim() ? { machineKey: importMachineKey.trim() } : {}),
        },
      });
      const imported = catalogResult(res);
      toastManager.add({
        type: "success",
        title: gt`Imported ${{ count: imported.importedCount }} repositories`,
        description: gt`Clone root: ${{ root: imported.defaultCloneRoot }}`,
      });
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
    setImporting(false);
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
      const cloned = catalogResult(res);
      toastManager.add({
        type: "success",
        title:
          cloned.status === "cloned"
            ? gt`Cloned ${{ repository: cloned.repository }}`
            : gt`Registered ${{ repository: cloned.repository }}`,
        description: cloned.workspaceRoot,
      });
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
    <>
      <SettingsSection
        {...setting("fleet-search")}
        headerAction={
          <Button size="xs" variant="ghost" disabled={syncing} onClick={() => void handleSyncNow()}>
            <RefreshCwIcon className={syncing ? "animate-spin" : undefined} />
            {syncing ? gt`Syncing…` : gt`Sync now`}
          </Button>
        }
      >
        <FleetSearchHostSection refreshTick={refreshTick} />
        <div className={`@container/config space-y-3 ${ITEM_ROW_CLASSNAME}`}>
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
                <SelectTrigger size="sm" className="w-full max-w-56" aria-label={gt`Machine`}>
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
          <div
            className={
              isSearchHost ? "grid gap-3 @min-[32rem]/config:grid-cols-[2fr_1fr_1fr]" : "max-w-sm"
            }
          >
            <div className="min-w-0 space-y-1 text-xs">
              <label htmlFor="fleet-default-clone-root" className="block font-medium">
                <T>Default clone folder</T>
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
                className="block text-xs wrap-anywhere text-muted-foreground"
              >
                {gt`Auto-cloned repos on handoff land here (defaults to ${{ path: inheritedCloneRoot }}).`}
              </span>
            </div>
            {isSearchHost ? (
              <>
                <label className="min-w-0 space-y-1 text-xs">
                  <span className="font-medium">
                    <T>Index limit (MB)</T>
                  </span>
                  <Input
                    size="sm"
                    type="number"
                    min={5}
                    value={maxMirrorMb}
                    onChange={(e) => setMaxMirrorMb(e.target.value)}
                  />
                </label>
                <label className="min-w-0 space-y-1 text-xs">
                  <span className="font-medium">
                    <T>Sync interval (s)</T>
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
          {!isSearchHost && route.host ? (
            <p className="text-xs text-muted-foreground">
              <T>
                The mirror cap and sync interval are set on the search host,{" "}
                <Var>{route.host.label ?? route.host.environmentId}</Var>.
              </T>
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <HardDriveIcon className="size-3.5" />
              {status ? (
                <span>
                  {gt`Index ${{ size: formatBytes(status.dbBytes) }} · Threads ${{ threads: status.totalThreads }} · Items ${{ items: status.totalItems }} · Repositories ${{ repos: status.totalRepos }}`}
                </span>
              ) : current ? (
                <span role="alert">
                  <T>Could not load fleet settings.</T>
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
              {saving ? gt`Saving…` : gt`Save changes`}
            </Button>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        {...setting("fleet-repos")}
        description={
          connectedEnvironments.length > 1 ? activeEnvironment?.entry.target.label : undefined
        }
        headerAction={
          <>
            <Button
              size="xs"
              variant="ghost"
              title={gt`See which machines have each project`}
              render={
                <Link
                  to="/settings/projects"
                  hash="projects-missing"
                  search={{ project: undefined, machine: undefined, checkout: undefined }}
                />
              }
            >
              <T>Projects</T>
            </Button>

            <Button
              size="xs"
              variant="ghost"
              aria-expanded={showImport}
              onClick={() => setShowImport((prev) => !prev)}
            >
              <UploadIcon />
              <T>Import repos.json</T>
            </Button>
          </>
        }
      >
        <div className={`space-y-3 ${ITEM_ROW_CLASSNAME}`}>
          {showImport ? (
            <div className="space-y-2 rounded-md border border-border/60 bg-background/60 p-3">
              <p className="text-xs text-muted-foreground">
                <T>Paste a repos.json manifest containing roots and repos.</T>
              </p>
              <Input
                size="sm"
                placeholder={gt`Optional machine key in roots`}
                disabled={importing}
                value={importMachineKey}
                onChange={(e) => setImportMachineKey(e.target.value)}
              />
              <textarea
                className="min-h-24 w-full rounded-md border border-input bg-background p-2 font-mono text-xs text-foreground"
                placeholder={gt`{"roots": {"mac": "~/mTalk"}, "repos": [{"repo": "owner/repo"}]}`}
                disabled={importing}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
              />
              <div className="flex flex-wrap justify-end gap-2">
                <Button size="sm" variant="ghost" onClick={() => setShowImport(false)}>
                  <T>Cancel</T>
                </Button>
                <Button
                  size="sm"
                  disabled={importing || !importText.trim()}
                  onClick={() => void handleImportJson()}
                >
                  <T>Import</T>
                </Button>
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <div className="min-w-0 flex-1 basis-48">
              <Input
                size="sm"
                placeholder={gt`owner/repo`}
                disabled={adding}
                value={newRepo}
                onChange={(e) => setNewRepo(e.target.value)}
              />
            </div>
            <div className="min-w-0 grow basis-40 sm:grow-0">
              <Input
                size="sm"
                placeholder={gt`Folder (optional)`}
                disabled={adding}
                value={newRepoDir}
                onChange={(e) => setNewRepoDir(e.target.value)}
              />
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={adding || !newRepo.trim()}
              onClick={() => void handleAddRepo()}
            >
              <PlusIcon className="size-3.5" />
              <T>Add repository</T>
            </Button>
          </div>

          <div className="divide-y divide-border/50">
            {!current ? (
              <p className="text-xs text-muted-foreground">{gt`Loading…`}</p>
            ) : !repoList ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span role="alert">
                  <T>Could not load repositories.</T>
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={triggerRefresh}
                >{gt`Try again`}</Button>
              </div>
            ) : repoList.repos.length > 0 ? (
              repoList.repos.map((repo) => {
                const isLocal = repo.presentOn.some((p) => p.environmentId === activeEnvironmentId);
                const machines = [
                  ...new Map(repo.presentOn.map((p) => [p.environmentId, p.machineLabel])).values(),
                ].join(", ");
                return (
                  <div
                    key={repo.repository}
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5 wrap-anywhere">
                      <div className="font-mono font-medium text-foreground">{repo.repository}</div>
                      <div className="text-xs text-muted-foreground">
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
                        disabled={cloningRepo !== null}
                        onClick={() =>
                          void handleCloneRepo(repo.repository, repo.remoteUrl, repo.title)
                        }
                      >
                        <DownloadIcon className="size-3" />
                        {cloningRepo === repo.repository ? gt`Cloning…` : gt`Clone here`}
                      </Button>
                    )}
                  </div>
                );
              })
            ) : (
              <p className="py-2 text-xs text-muted-foreground">
                <T>Sync local Git projects or import repos.json to add repositories.</T>
              </p>
            )}
          </div>
        </div>
      </SettingsSection>
    </>
  );
}
