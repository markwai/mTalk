import {
  MtalkConfigError,
  isSecretReference,
  type MtalkConfigScope,
  type MtalkSafetyTier,
} from "@t3tools/contracts";

// Allow-list: newly added settings require an explicit safety decision before chat can change them.
const reversibleSettings = new Set([
  "favorites",
  "providerModelPreferences",
  "worktreeCleanup",
  "storageCleanup",
  "worktreesDirectory",
  "fastWorktreeCheckout",
  "responseStreamingMode",
  "enableProviderUpdateChecks",
  "keepAwakeWhileAgentsWork",
  "speechModelId",
  "speechAcceleration",
  "speechModelUnloadTimeout",
  "speechProjectCustomWords",
  "speechPostProcessingModelSelection",
  "defaultAutoPull",
  "projectAutoPullOverrides",
  "defaultModelSelection",
  "fallbackModelSelection",
  "deviceOnboardingCompleted",
  "githubStarPromptDismissed",
  "sidebarAutoSettleAfterDays",
  "compactIdleThreads",
  "idleCompaction",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "snoozeLimitedThreads",
  "snoozePresets",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "workflowSkippedRunsKept",
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "backgroundActivityProfile",
  "defaultTheme",
  "defaultThemeSetAt",
  "defaultAppearance",
  "defaultAppearanceSetAt",
  "environmentIcon",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "addProjectBaseDirectory",
  "ghqCloneLayout",
  "textGenerationModelSelection",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "sourceControlWriterModelSelection",
  "reviewGuidesEnabled",
  "reviewGuideModelSelection",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  "offeredSourceControlProviders",
  "usageHistoryRetentionDays",
  "usagePriceOverrides",
  "usageModelAliases",
  "usageCard",
  "usageAccountOrder",
  "mtalkReviewGateRepository",
  "disabledSkills",
]);
const forbiddenSettings = new Set([
  "requireConnectDeviceApproval",
  "enablePreviewTunnel",
  "secretProviders",
  "observability",
  "auth",
  "managedPolicy",
  "sessions",
  "pairings",
  "tunnels",
  "uninstall",
  "projects",
  "threads",
  "mtalkUsageOwnAgySignIn",
  "mtalkHubRoutingPaused",
  "mtalkHubRoutingLocalPolicy",
]);
const confirmSettings = new Set([
  "workstreamModelSelection",
  "agentFeedback",
  "continueThreadsAfterServerUpdate",
  "enableAgentBrowserAccess",
  "cloudSpeechCredentials",
  "projectAgentBrowserAccessOverrides",
  "defaultProjectScripts",
  "projectScriptOverrides",
  "defaultRuntimeMode",
  "projectSettingsOverrides",
  "enableAgentDeviceAccess",
  "enableDeviceSupport",
  "deviceHosts",
  "easDeviceHosts",
  "simlockDeviceHosts",
  "simlockDeviceHostsEnabled",
  "autoResumeLimitedThreads",
  "guestSharingEnabled",
  "linkedEnvironmentsEnabled",
  "workflowsEnabled",
  "threadGroupsEnabled",
  "mcpGatewayEnabled",
  "environmentName",
  "promptSuggestionsEnabled",
  "sourceControlHosts",
  "providerInstances",
  "usageLimitSources",
  "textGenerators",
  "mcpServers",
]);
export function classify(scope: MtalkConfigScope, path: string, value: unknown): MtalkSafetyTier {
  if (scope === "fleetProfile") {
    return path === "configRepoFullName" ? "tier2" : "tier3";
  }
  if (scope === "mcpServers") return "tier2";
  if (scope === "keybindings") return JSON.stringify(value).includes("script.") ? "tier2" : "tier1";
  const keys = path ? [path.split(".")[0]!] : Object.keys(record(value));
  if (
    keys.some(
      (key) =>
        forbiddenSettings.has(key) || (!reversibleSettings.has(key) && !confirmSettings.has(key)),
    )
  )
    return "tier3";
  return keys.every((key) => reversibleSettings.has(key)) ? "tier1" : "tier2";
}
export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
const nonSecretTokenKey =
  /(?:per[-_]?million[-_]?tokens|max[-_]?tokens|token[-_]?(?:count|limit|budget|rate|cost|price))/i;
const secretKey =
  /(?:secret|token|password|credential|api[-_]?key|authorization|private[-_]?key|passphrase|bearer)/i;
const isSecretKey = (name: string) => secretKey.test(name) && !nonSecretTokenKey.test(name);
export function redact(value: unknown, key = ""): unknown {
  if (key === "managementKey" && value)
    return record(value).fromRequest === true ? { fromRequest: true } : { stored: true };
  if (isSecretReference(value) || value === "••••••") return { stored: true };
  if (isSecretKey(key) && value !== null && value !== "") return { stored: true };
  if (Array.isArray(value)) return value.map((entry) => redact(entry));
  if (value !== null && typeof value === "object") {
    const obj = record(value);
    return Object.fromEntries(
      Object.entries(obj).map(([name, entry]) => [
        name,
        name === "value" &&
        (obj.sensitive === true ||
          obj.valueRedacted === true ||
          (typeof obj.name === "string" && isSecretKey(obj.name)))
          ? { stored: entry !== "" || obj.valueRedacted === true }
          : redact(entry, name),
      ]),
    );
  }
  return value;
}
export function rejectPlainSecrets(value: unknown, key = ""): void {
  if (
    isSecretReference(value) &&
    Object.keys(record(value)).every((name) => name === "provider" || name === "reference")
  )
    return;
  if (isSecretKey(key) && value !== null && value !== "") {
    throw new MtalkConfigError({
      code: "secret",
      message:
        "Plaintext secrets are refused. Use request_secret and a secret reference in Settings.",
    });
  }
  if (Array.isArray(value)) {
    for (const entry of value) rejectPlainSecrets(entry);
    return;
  }
  if (value !== null && typeof value === "object") {
    const obj = record(value);
    for (const [name, entry] of Object.entries(obj)) {
      if (
        name === "value" &&
        (obj.sensitive === true || (typeof obj.name === "string" && isSecretKey(obj.name))) &&
        typeof entry === "string" &&
        entry !== ""
      ) {
        throw new MtalkConfigError({
          code: "secret",
          message:
            "Plaintext secrets are refused. Use request_secret and a secret reference in Settings.",
        });
      }
      rejectPlainSecrets(entry, name);
    }
  }
}
export function segments(path: string): string[] {
  const keys = path === "" ? [] : path.split(".");
  if (keys.some((key) => !key || ["__proto__", "prototype", "constructor"].includes(key))) {
    throw new MtalkConfigError({
      code: "invalid",
      message: "Use a dotted config path without prototype keys.",
    });
  }
  return keys;
}
export function at(value: unknown, path: string): unknown {
  return segments(path).reduce((current, key) => record(current)[key], value) ?? null;
}
export function hasPath(value: unknown, path: string): boolean {
  const keys = segments(path);
  let current = value;
  for (const key of keys) {
    if (!Object.hasOwn(record(current), key)) return false;
    current = record(current)[key];
  }
  return true;
}
export function replace(value: unknown, path: string, next: unknown): unknown {
  const keys = segments(path);
  if (!keys.length) return next;
  const [key, ...rest] = keys;
  const result = { ...record(value) };
  if (!rest.length && next === undefined) delete result[key!];
  else result[key!] = replace(result[key!], rest.join("."), next);
  return result;
}
