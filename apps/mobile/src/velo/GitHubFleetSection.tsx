import { carriesLinkCredentials } from "@t3tools/shared/hostClassification";
import { needsFleetConnection } from "@t3tools/client-runtime/velo/usage/fleet";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { environmentPresentations } from "../state/presentation";
import { FleetMachineReading } from "./FleetMachineReading";
import { FleetSearchHostSummary, FleetSearchHostToggle } from "./FleetSearchHost";
import { FleetUsage, FleetUsageHost } from "./usage/FleetUsage";
import type { VeloConfigRepoRef, VeloPublishedEnvironment } from "@t3tools/contracts";
import { sortPublishedEndpoints } from "@t3tools/client-runtime/velo/remote";
import {
  buildCreateConfigRepoUrl,
  DEFAULT_VELO_CONFIG_REPO_NAME,
  discoverInstalledConfigRepos,
  exchangeGitHubTokenForRemotePairing,
  fetchGitHubUser,
  listPublishedEnvironmentsInRepo,
  pickConfigRepo,
  verifyConfigRepo,
  pollGitHubDeviceFlow,
  refreshGitHubDeviceTokens,
  removeEnvironmentFromRepo,
  startGitHubDeviceFlow,
  type GitHubAuthTokens,
  type GitHubDeviceCodeResponse,
} from "@t3tools/shared/velo/githubApp";
import * as Clipboard from "expo-clipboard";
import * as SecureStore from "expo-secure-store";
import { T, useGT, Var } from "gt-react-native";
import {
  LEGACY_MOBILE_GITHUB_PROFILE_KEY,
  LEGACY_MOBILE_GITHUB_TOKENS_KEY,
} from "@t3tools/shared/legacyIdentity";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../components/ui/AppText";
import { confirm } from "../components/ui/Dialog";
import { buildPairingUrl } from "../features/connection/pairing";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { useAppForeground } from "../lib/appState";

const STORAGE_KEY_TOKENS = "velo.github.tokens.v1";
const STORAGE_KEY_PROFILE = "velo.github.profile.v1";
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
// Expo inlines each EXPO_PUBLIC_ read at build time, so both names are spelled out.
const DEFAULT_GITHUB_CLIENT_ID = (
  process.env.EXPO_PUBLIC_VELO_GITHUB_CLIENT_ID ??
  process.env.EXPO_PUBLIC_MTALK_GITHUB_CLIENT_ID ??
  ""
).trim();

// SecureStore calls already in progress must finish before a sign-out deletes both keys.
let signInGeneration = 0;
let storageQueue = Promise.resolve();
function invalidateSignIn() {
  signInGeneration += 1;
  return signInGeneration;
}
function persistIfCurrent(generation: number, write: () => Promise<void>) {
  const saved = storageQueue.then(async () => {
    if (generation === signInGeneration) await write();
  });
  storageQueue = saved.catch(() => {});
  return saved;
}

const signedInFetch =
  (generation: number): typeof fetch =>
  async (request, init) => {
    if (generation !== signInGeneration) throw new Error("GitHub sign-in changed.");
    return fetch(request, init);
  };

interface CachedMobileProfile {
  readonly githubClientId: string;
  readonly ownerLogin: string;
  readonly ownerGithubId?: number;
  readonly availableRepos?: ReadonlyArray<VeloConfigRepoRef>;
  readonly selectionRequired?: boolean;
  readonly configRepo: VeloConfigRepoRef | null;
  readonly environments: ReadonlyArray<VeloPublishedEnvironment>;
  readonly lastSyncedAt: string | null;
}

async function loadGitHubProfile(
  activeClientId: string,
  accessToken: string,
  previous: CachedMobileProfile | null,
  selection?: VeloConfigRepoRef,
) {
  const user = await fetchGitHubUser(accessToken);
  const repos = await discoverInstalledConfigRepos(accessToken);
  const sameOwner =
    previous?.ownerGithubId === undefined
      ? previous?.ownerLogin === user.login
      : previous.ownerGithubId === user.id;
  const pinned = selection ?? (sameOwner ? (previous?.configRepo ?? null) : null);
  const configRepo = pickConfigRepo(repos, pinned);
  const environments = configRepo
    ? await listPublishedEnvironmentsInRepo({
        accessToken,
        owner: configRepo.owner,
        repo: configRepo.repo,
      })
    : [];
  const nextProfile = {
    githubClientId: activeClientId,
    ownerLogin: user.login,
    ownerGithubId: user.id,
    availableRepos: configRepo ? [] : repos,
    selectionRequired: !configRepo,
    configRepo: configRepo ?? pinned,
    environments,
    lastSyncedAt: new Date().toISOString(),
  };

  return { nextProfile, noRepositories: repos.length === 0 };
}

export function GitHubFleetSection(props: {
  readonly savedEnvironments?: readonly { readonly environmentId: string }[];
  readonly onConnectPairingUrl: (
    pairingUrl: string,
    expectedEnvironmentId?: VeloPublishedEnvironment["environmentId"],
  ) => Promise<{ readonly ok: boolean; readonly error: string | null }>;
  readonly onConnectedAny?: () => void;
}) {
  const gt = useGT();
  const screenFocused = useIsFocused();
  const appForeground = useAppForeground();
  const pollingActive = screenFocused && appForeground;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const connected = [...presentations].filter(
    ([, presentation]) => presentation.connection.phase === "connected",
  );
  const writerId = connected[0]?.[0];
  const isLight = useAppearancePreferences().themeAppearance === "light";
  const primaryBtnBg = isLight ? "#111827" : "#f4f4f5";
  const primaryBtnText = isLight ? "#ffffff" : "#111827";

  const [clientId, setClientId] = useState(DEFAULT_GITHUB_CLIENT_ID);
  const [showCustomClientId, setShowCustomClientId] = useState(
    DEFAULT_GITHUB_CLIENT_ID.length === 0,
  );
  const [profile, setProfile] = useState<CachedMobileProfile | null>(null);
  const [credentialsLoaded, setCredentialsLoaded] = useState(false);
  const [tokens, setTokens] = useState<GitHubAuthTokens | null>(null);
  const [deviceAuth, setDeviceAuth] = useState<GitHubDeviceCodeResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [connectingEnvId, setConnectingEnvId] = useState<string | null>(null);
  const [removingEnvId, setRemovingEnvId] = useState<string | null>(null);
  const [connectingAll, setConnectingAll] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [pollingNow, setPollingNow] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const pollIntervalSecRef = useRef(6);
  const lastPollAtRef = useRef(0);
  const pollInFlightRef = useRef(false);

  const completeSignIn = useCallback(
    async (
      activeClientId: string,
      nextTokens: GitHubAuthTokens,
      generation: number,
      selection?: VeloConfigRepoRef,
    ) => {
      setBusy(true);
      setStatusError(null);
      try {
        const { nextProfile, noRepositories } = await loadGitHubProfile(
          activeClientId,
          nextTokens.accessToken,
          profile,
          selection,
        );
        await persistIfCurrent(generation, async () => {
          await SecureStore.setItemAsync(STORAGE_KEY_TOKENS, JSON.stringify(nextTokens));
          await SecureStore.setItemAsync(STORAGE_KEY_PROFILE, JSON.stringify(nextProfile));
          await Promise.allSettled([
            SecureStore.deleteItemAsync(LEGACY_MOBILE_GITHUB_TOKENS_KEY),
            SecureStore.deleteItemAsync(LEGACY_MOBILE_GITHUB_PROFILE_KEY),
          ]);
        });
        if (generation !== signInGeneration) return;
        setTokens(nextTokens);
        setProfile(nextProfile);
        if (noRepositories) {
          setStatusError(
            gt`No ${{ repo: DEFAULT_VELO_CONFIG_REPO_NAME }} repository installed for this GitHub App yet.`,
          );
        }
      } catch (err) {
        if (generation === signInGeneration)
          setStatusError(err instanceof Error ? err.message : String(err));
      }
      if (generation === signInGeneration) setBusy(false);
    },
    [gt, profile],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads cached GitHub profile & tokens from SecureStore on mount
  useEffect(() => {
    let cancelled = false;
    const generation = signInGeneration;
    void storageQueue
      .then(() =>
        Promise.all([
          SecureStore.getItemAsync(STORAGE_KEY_PROFILE).then(
            (val) => val ?? SecureStore.getItemAsync(LEGACY_MOBILE_GITHUB_PROFILE_KEY),
          ),
          SecureStore.getItemAsync(STORAGE_KEY_TOKENS).then(
            (val) => val ?? SecureStore.getItemAsync(LEGACY_MOBILE_GITHUB_TOKENS_KEY),
          ),
        ]),
      )
      .then(([rawProfile, rawTokens]) => {
        if (cancelled || generation !== signInGeneration) return;
        if (rawProfile) {
          const parsed = JSON.parse(rawProfile) as CachedMobileProfile;
          setProfile(parsed);
          if (parsed.githubClientId) setClientId(parsed.githubClientId);
        }
        if (rawTokens) {
          setTokens(JSON.parse(rawTokens) as GitHubAuthTokens);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setCredentialsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const runSinglePoll = useCallback(
    async (activeClientId: string, activeDeviceCode: string): Promise<"continue" | "done"> => {
      if (pollInFlightRef.current) return "continue";
      const generation = signInGeneration;
      pollInFlightRef.current = true;
      lastPollAtRef.current = Date.now();
      setPollingNow(true);
      return await (async () => {
        const res = await pollGitHubDeviceFlow({
          clientId: activeClientId,
          deviceCode: activeDeviceCode,
        });
        if (generation !== signInGeneration) return "done";
        if (res.status === "authorized") {
          setDeviceAuth(null);
          await completeSignIn(activeClientId, res.tokens, generation);
          return "done";
        }
        if (res.status === "slow_down") {
          pollIntervalSecRef.current = Math.max(pollIntervalSecRef.current + 5, res.interval + 1);
          return "continue";
        }
        if (res.status === "expired" || res.status === "denied") {
          setDeviceAuth(null);
          setStatusError(
            res.status === "expired" ? gt`GitHub sign-in expired.` : gt`GitHub sign-in was denied.`,
          );
          return "done";
        }
        return "continue";
      })()
        .catch((err: unknown) => {
          setStatusError(err instanceof Error ? err.message : String(err));
          return "continue" as const;
        })
        .finally(() => {
          pollInFlightRef.current = false;
          setPollingNow(false);
        });
    },
    [completeSignIn, gt],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls GitHub App Device Flow with slow_down backoff and immediate resume on iOS foreground
  useEffect(() => {
    if (!deviceAuth || !clientId.trim()) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const activeClientId = clientId.trim();
    const activeDeviceCode = deviceAuth.deviceCode;
    pollIntervalSecRef.current = Math.max(6, deviceAuth.interval + 1);

    const scheduleNext = (delayMs?: number) => {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      const waitMs = delayMs ?? pollIntervalSecRef.current * 1000;
      timer = setTimeout(
        () => {
          void runSinglePoll(activeClientId, activeDeviceCode).then((outcome) => {
            if (!cancelled && outcome === "continue") {
              scheduleNext();
            }
          });
        },
        Math.max(0, waitMs),
      );
    };

    scheduleNext();

    const appStateSub = AppState.addEventListener("change", (nextState) => {
      if (cancelled || nextState !== "active") return;
      const elapsedMs = Date.now() - lastPollAtRef.current;
      const minWaitMs = pollIntervalSecRef.current * 1000;
      scheduleNext(elapsedMs >= minWaitMs ? 250 : minWaitMs - elapsedMs + 250);
    });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      appStateSub.remove();
    };
  }, [deviceAuth, clientId, runSinglePoll]);

  const ensureFreshAccessToken = async (
    currentClientId: string,
    currentTokens: GitHubAuthTokens,
    generation: number,
  ): Promise<GitHubAuthTokens> => {
    const needsRefresh =
      currentTokens.expiresAtEpochMs !== null &&
      currentTokens.expiresAtEpochMs - Date.now() < TOKEN_REFRESH_MARGIN_MS;
    if (!needsRefresh || !currentTokens.refreshToken) return currentTokens;
    const refreshed = await refreshGitHubDeviceTokens({
      clientId: currentClientId,
      refreshToken: currentTokens.refreshToken,
    });
    await persistIfCurrent(generation, () =>
      SecureStore.setItemAsync(STORAGE_KEY_TOKENS, JSON.stringify(refreshed)),
    );
    if (generation !== signInGeneration) throw new Error("GitHub sign-in changed.");
    setTokens(refreshed);
    return refreshed;
  };

  const handleStartSignIn = async () => {
    if (!clientId.trim()) return;
    setBusy(true);
    setStatusError(null);
    setCopiedCode(false);
    try {
      const started = await startGitHubDeviceFlow(clientId.trim());
      lastPollAtRef.current = Date.now();
      setDeviceAuth(started);
      await Clipboard.setStringAsync(started.userCode).catch(() => {});
      setCopiedCode(true);
      await Linking.openURL(started.verificationUri);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    }

    setBusy(false);
  };

  const handleRefreshFleet = async (selection?: VeloConfigRepoRef) => {
    if (!profile || !tokens) return;
    const generation = signInGeneration;
    setBusy(true);
    setStatusError(null);
    try {
      const fresh = await ensureFreshAccessToken(profile.githubClientId, tokens, generation);
      if (generation !== signInGeneration) return;
      await completeSignIn(profile.githubClientId, fresh, generation, selection);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    }

    setBusy(false);
  };

  const handleSignOut = async () => {
    const generation = invalidateSignIn();
    setTokens(null);
    setProfile(null);
    setDeviceAuth(null);
    setStatusError(null);
    setBusy(false);
    await persistIfCurrent(generation, async () => {
      await Promise.allSettled([
        SecureStore.deleteItemAsync(STORAGE_KEY_TOKENS),
        SecureStore.deleteItemAsync(STORAGE_KEY_PROFILE),
        SecureStore.deleteItemAsync(LEGACY_MOBILE_GITHUB_TOKENS_KEY),
        SecureStore.deleteItemAsync(LEGACY_MOBILE_GITHUB_PROFILE_KEY),
      ]);
    });
  };

  const handleRemoveEnvironment = (env: VeloPublishedEnvironment) => {
    if (!profile?.configRepo || !tokens) return;
    const generation = signInGeneration;
    const repo = profile.configRepo;
    confirm({
      title: gt`Remove ${{ label: env.label }} from fleet?`,
      message: gt`Writes a removal marker and deletes this Mac's fleet entry using your GitHub sign-in. Remaining Macs will revoke fleet sessions and relink within one sync.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => {
        if (generation !== signInGeneration) return;
        setRemovingEnvId(env.environmentId);
        setStatusError(null);
        void (async () => {
          const fresh = await ensureFreshAccessToken(profile.githubClientId, tokens, generation);
          const guarded = signedInFetch(generation);
          await verifyConfigRepo(fresh.accessToken, repo, guarded);
          await removeEnvironmentFromRepo(
            {
              accessToken: fresh.accessToken,
              owner: repo.owner,
              repo: repo.repo,
              marker: {
                version: 1,
                environmentId: env.environmentId,
                label: env.label,
                removedAt: new Date().toISOString(),
                removedBy: "mobile",
              },
            },
            guarded,
          );
          const nextProfile: CachedMobileProfile = {
            ...profile,
            environments: profile.environments.filter(
              (entry) => entry.environmentId !== env.environmentId,
            ),
            lastSyncedAt: new Date().toISOString(),
          };
          await persistIfCurrent(generation, () =>
            SecureStore.setItemAsync(STORAGE_KEY_PROFILE, JSON.stringify(nextProfile)),
          );
          if (generation === signInGeneration) setProfile(nextProfile);
        })()
          .catch((err: unknown) => {
            setStatusError(err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            setRemovingEnvId(null);
          });
      },
    });
  };

  const handleConnectEnvironment = async (
    env: VeloPublishedEnvironment,
    options?: { readonly notifyOnSuccess?: boolean },
  ): Promise<boolean> => {
    if (!profile || !tokens || !needsFleetConnection(env.environmentId, props.savedEnvironments))
      return false;
    const generation = signInGeneration;
    const ordered = sortPublishedEndpoints(env.endpoints).filter((endpoint) =>
      carriesLinkCredentials(endpoint.url),
    );
    if (ordered.length === 0) {
      setStatusError(gt`No endpoints published for ${{ label: env.label }}.`);
      return false;
    }
    setConnectingEnvId(env.environmentId);
    setStatusError(null);
    return await (async () => {
      const fresh = await ensureFreshAccessToken(profile.githubClientId, tokens, generation);
      let connectedAny = false;
      let lastErr: string | null = null;
      for (const endpoint of ordered) {
        try {
          const exchanged = await exchangeGitHubTokenForRemotePairing(
            {
              targetBaseUrl: endpoint.url,
              githubAccessToken: fresh.accessToken,
              clientLabel: gt`Velo Mobile`,
              // The address may since belong to another device; never send it the GitHub token.
              expectedEnvironmentId: env.environmentId,
            },
            signedInFetch(generation),
          );
          if (generation !== signInGeneration) return false;
          const pairingUrl = buildPairingUrl(endpoint.url, exchanged.pairingCode);
          const outcome = await props.onConnectPairingUrl(pairingUrl, env.environmentId);
          if (outcome.ok) {
            connectedAny = true;
          } else if (outcome.error) {
            lastErr = outcome.error;
          }
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }
      if (!connectedAny) {
        setStatusError(lastErr ?? gt`Could not reach ${{ label: env.label }}.`);
        return false;
      }
      if (options?.notifyOnSuccess !== false) {
        props.onConnectedAny?.();
      }
      return true;
    })().finally(() => {
      setConnectingEnvId(null);
    });
  };

  const handleConnectAll = async () => {
    const generation = signInGeneration;
    if (!profile) return;
    setConnectingAll(true);
    let anyConnected = false;
    await (async () => {
      for (const env of profile.environments) {
        if (!needsFleetConnection(env.environmentId, props.savedEnvironments)) continue;
        if (generation !== signInGeneration) break;
        const ok = await handleConnectEnvironment(env, { notifyOnSuccess: false });
        if (ok) anyConnected = true;
      }
    })().finally(() => {
      setConnectingAll(false);
    });
    if (anyConnected) {
      props.onConnectedAny?.();
    }
  };

  if (!credentialsLoaded) return null;

  return (
    <View collapsable={false} className="gap-3">
      <View collapsable={false} className="gap-4 rounded-[26px] bg-grouped-card p-5">
        {!profile ? (
          <>
            <View className="gap-1.5">
              <Text className="text-base font-t3-semibold text-foreground">
                <T>Sign in with GitHub</T>
              </Text>
              <Text className="text-sm leading-normal text-foreground-muted">
                <T>
                  Connect once to your private <Var>{DEFAULT_VELO_CONFIG_REPO_NAME}</Var> repo to
                  discover all of your Macs and sync routes automatically across Wi-Fi and cellular.
                </T>
              </Text>
            </View>

            {showCustomClientId ? (
              <AppTextInput
                value={clientId}
                onChangeText={setClientId}
                placeholder={gt`GitHub App Client ID (Iv23...)`}
                autoCapitalize="none"
                autoCorrect={false}
                className="rounded-xl border border-border-subtle px-3.5 py-3 text-sm text-foreground"
              />
            ) : null}

            {deviceAuth ? (
              <View className="gap-3 rounded-2xl bg-subtle p-4">
                <Text className="text-xs text-foreground-muted">
                  <T>Enter this code in GitHub to authorize:</T>
                </Text>
                <View className="flex-row items-center justify-between gap-2">
                  <Text className="font-mono text-2xl font-t3-bold tracking-wider text-foreground">
                    {deviceAuth.userCode}
                  </Text>
                  <Pressable
                    onPress={() => {
                      void Clipboard.setStringAsync(deviceAuth.userCode).then(() =>
                        setCopiedCode(true),
                      );
                    }}
                    className="rounded-full border border-border-subtle px-3 py-1.5"
                  >
                    <Text className="text-xs font-t3-medium text-foreground">
                      {copiedCode ? gt`Copied` : gt`Copy code`}
                    </Text>
                  </Pressable>
                </View>

                <Pressable
                  disabled={pollingNow || busy}
                  onPress={() => {
                    if (!clientId.trim()) return;
                    void runSinglePoll(clientId.trim(), deviceAuth.deviceCode);
                  }}
                  style={{
                    backgroundColor: primaryBtnBg,
                    opacity: pollingNow || busy ? 0.6 : 1,
                  }}
                  className="items-center rounded-full px-4 py-2.5"
                >
                  <Text style={{ color: primaryBtnText }} className="text-xs font-t3-semibold">
                    {pollingNow || busy ? gt`Checking GitHub…` : gt`I authorized it, continue`}
                  </Text>
                </Pressable>

                <View className="flex-row items-center justify-between gap-2">
                  <Pressable onPress={() => void Linking.openURL(deviceAuth.verificationUri)}>
                    <Text className="text-xs font-t3-medium text-foreground underline">
                      <T>Open github.com/login/device</T>
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setDeviceAuth(null);
                      setStatusError(null);
                    }}
                  >
                    <Text className="text-xs text-foreground-muted underline">
                      <T>Cancel</T>
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View className="gap-3">
                <Pressable
                  disabled={busy || !clientId.trim()}
                  onPress={() => void handleStartSignIn()}
                  style={{
                    backgroundColor: primaryBtnBg,
                    opacity: busy || !clientId.trim() ? 0.5 : 1,
                  }}
                  className="items-center rounded-full px-5 py-3.5"
                >
                  <Text style={{ color: primaryBtnText }} className="text-sm font-t3-semibold">
                    {busy ? gt`Starting…` : gt`Sign in with GitHub`}
                  </Text>
                </Pressable>

                <View className="flex-row flex-wrap items-center justify-between gap-2 px-1">
                  <Pressable
                    onPress={() =>
                      void Linking.openURL(buildCreateConfigRepoUrl(DEFAULT_VELO_CONFIG_REPO_NAME))
                    }
                  >
                    <Text className="text-xs text-foreground-muted underline">
                      <T>
                        First time? Create <Var>{DEFAULT_VELO_CONFIG_REPO_NAME}</Var> repo
                      </T>
                    </Text>
                  </Pressable>
                  {DEFAULT_GITHUB_CLIENT_ID.length > 0 ? (
                    <Pressable onPress={() => setShowCustomClientId((v) => !v)}>
                      <Text className="text-xs text-foreground-muted underline">
                        {showCustomClientId ? gt`Hide custom app` : gt`Custom GitHub App`}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            )}
          </>
        ) : (
          <>
            <View className="flex-row items-center justify-between gap-2">
              <View className="flex-1">
                <Text className="text-base font-t3-semibold text-foreground">
                  @{profile.ownerLogin}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {profile.availableRepos?.length
                    ? gt`Choose an option`
                    : profile.selectionRequired
                      ? gt`No config repo installed`
                      : (profile.configRepo?.fullName ?? gt`No config repo installed`)}
                </Text>
              </View>
              <View className="flex-row items-center gap-3">
                <Pressable disabled={busy} onPress={() => void handleRefreshFleet()}>
                  <Text className="text-xs font-t3-medium text-foreground">
                    {busy ? gt`Syncing…` : gt`Sync`}
                  </Text>
                </Pressable>
                <Pressable onPress={() => void handleSignOut()}>
                  <Text className="text-xs text-foreground-muted">
                    <T>Sign out</T>
                  </Text>
                </Pressable>
              </View>
            </View>

            {profile.availableRepos?.map((repo) => (
              <Pressable
                key={repo.repositoryId}
                disabled={busy}
                onPress={() => void handleRefreshFleet(repo)}
                accessibilityRole="button"
                className="py-3"
              >
                <Text className="text-sm text-foreground underline">{repo.fullName}</Text>
              </Pressable>
            ))}
            {profile.environments.filter((env) =>
              needsFleetConnection(env.environmentId, props.savedEnvironments),
            ).length > 1 ? (
              <Pressable
                disabled={connectingAll || connectingEnvId !== null}
                onPress={() => void handleConnectAll()}
                style={{
                  backgroundColor: primaryBtnBg,
                  opacity: connectingAll || connectingEnvId !== null ? 0.5 : 1,
                }}
                className="items-center rounded-full px-5 py-3"
              >
                <Text style={{ color: primaryBtnText }} className="text-sm font-t3-semibold">
                  {connectingAll ? gt`Connecting fleet…` : gt`Connect all Macs`}
                </Text>
              </Pressable>
            ) : null}

            {profile.environments.length === 0 ? (
              <Text className="text-xs leading-normal text-foreground-muted">
                <T>
                  No fleet machines published yet. Sign in with GitHub on a Mac to publish its
                  endpoints automatically.
                </T>
              </Text>
            ) : (
              <View className="gap-2">
                {profile.environments.map((env) => {
                  const isSaved = !needsFleetConnection(env.environmentId, props.savedEnvironments);
                  return (
                    <View
                      key={env.environmentId}
                      className="flex-row items-center justify-between gap-2 rounded-2xl bg-subtle px-3.5 py-3"
                    >
                      <View className="flex-1">
                        <Text className="text-sm font-t3-medium text-foreground">{env.label}</Text>
                        <Text numberOfLines={1} className="text-xs text-foreground-muted">
                          {env.endpoints.map((ep) => ep.kind).join(" · ") || gt`No endpoints`}
                        </Text>
                        <FleetMachineReading
                          environmentId={env.environmentId}
                          active={pollingActive}
                        />
                        <FleetUsage environmentId={env.environmentId} writerId={writerId} />
                        <FleetSearchHostToggle
                          environmentId={env.environmentId}
                          label={env.label}
                        />
                      </View>
                      <View className="flex-row items-center gap-2">
                        {isSaved ? null : (
                          <Pressable
                            disabled={connectingAll || connectingEnvId === env.environmentId}
                            onPress={() => void handleConnectEnvironment(env)}
                            style={{
                              backgroundColor: primaryBtnBg,
                              opacity:
                                connectingAll || connectingEnvId === env.environmentId ? 0.5 : 1,
                            }}
                            className="rounded-full px-4 py-2"
                          >
                            <Text
                              style={{ color: primaryBtnText }}
                              className="text-xs font-t3-semibold"
                            >
                              {connectingEnvId === env.environmentId
                                ? gt`Connecting…`
                                : gt`Connect`}
                            </Text>
                          </Pressable>
                        )}
                        {profile.configRepo ? (
                          <Pressable
                            disabled={removingEnvId === env.environmentId}
                            onPress={() => handleRemoveEnvironment(env)}
                            style={{ opacity: removingEnvId === env.environmentId ? 0.5 : 1 }}
                            className="rounded-full border border-border-subtle px-3 py-2"
                          >
                            <Text className="text-xs font-t3-medium text-danger-foreground">
                              {removingEnvId === env.environmentId ? gt`Removing…` : gt`Remove`}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    </View>
                  );
                })}
              </View>
            )}

            <Text className="text-xs leading-normal text-foreground-muted">
              <T>
                Lost or stolen Mac? Remove it here, then revoke the Velo GitHub app on GitHub and
                sign in again on your remaining Macs and phone.
              </T>
            </Text>
          </>
        )}

        {!tokens && writerId ? (
          <View className="gap-3">
            {connected.map(([id, presentation]) => (
              <View key={id} className="gap-2 rounded-2xl bg-subtle p-3">
                <Text className="text-sm font-t3-medium text-foreground">
                  {presentation.entry.target.label}
                </Text>
                <FleetMachineReading environmentId={id} active={pollingActive} />
                <FleetUsage environmentId={id} writerId={writerId} />
                <FleetSearchHostToggle environmentId={id} label={presentation.entry.target.label} />
              </View>
            ))}
          </View>
        ) : null}
        <FleetUsageHost />
        <FleetSearchHostSummary />
        {statusError ? <Text className="text-xs text-danger-foreground">{statusError}</Text> : null}
      </View>
    </View>
  );
}
