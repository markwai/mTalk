import {
  ClaudeSettings,
  CodexSettings,
  type ExecutionEnvironmentPlatformOs,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const SAFE_SHELL_BINARY_PATTERN = /^[A-Za-z0-9_./:\\-]+$/;

function quoteProviderBinary(
  binaryPath: string,
  fallback: string,
  platform: ExecutionEnvironmentPlatformOs,
): string {
  if (
    SAFE_SHELL_BINARY_PATTERN.test(binaryPath) &&
    (platform === "windows" || !binaryPath.includes("\\"))
  ) {
    return binaryPath;
  }
  if (platform === "windows") return `& '${binaryPath.replaceAll("'", "''")}'`;
  if (platform === "darwin" || platform === "linux") {
    if (binaryPath.startsWith("~/") || binaryPath.startsWith("~\\")) {
      return `~/'${binaryPath.slice(2).replaceAll("'", `'"'"'`)}'`;
    }
    return `'${binaryPath.replaceAll("'", `'"'"'`)}'`;
  }
  return fallback;
}

export function getOnboardingProviderState(provider: ServerProvider | undefined) {
  if (provider === undefined) return "checking";
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (!provider.installed && provider.status === "warning" && provider.auth.status === "unknown")
    return "checking";
  if (!provider.installed) return "install";
  if (provider.auth.status === "unauthenticated") return "signIn";
  if (provider.status === "ready") return "ready";
  return "attention";
}

/** The terminal sign-in command for Claude Code and Codex; other agents have none. */
export function resolveOnboardingProviderLoginCommand(
  provider: ServerProvider,
  settings: ServerSettings,
  platform: ExecutionEnvironmentPlatformOs,
): string | null {
  const instance = settings.providerInstances[provider.instanceId];

  if (provider.driver === "claudeAgent") {
    const config = decodeClaudeSettings(instance?.config ?? {});
    const binaryPath = Option.isSome(config) ? config.value.binaryPath : "claude";
    return `${quoteProviderBinary(binaryPath, "claude", platform)} auth login`;
  }

  if (provider.driver === "codex") {
    const config = decodeCodexSettings(instance?.config ?? {});
    const binaryPath = Option.isSome(config) ? config.value.binaryPath : "codex";
    return `${quoteProviderBinary(binaryPath, "codex", platform)} login`;
  }

  return null;
}

const VENDOR_INSTALL_DRIVERS = ["claudeAgent", "codex", "antigravity"] as const;

export type ProviderSuggestedTerminalAction =
  | { readonly kind: "install"; readonly command: string }
  | { readonly kind: "signIn"; readonly command: string }
  | { readonly kind: "shell"; readonly command: null };

export function resolveProviderSuggestedTerminalAction(
  provider: ServerProvider | undefined,
  settings: ServerSettings | undefined,
  platform: ExecutionEnvironmentPlatformOs | undefined,
): ProviderSuggestedTerminalAction {
  if (!provider || !platform) return { kind: "shell", command: null };

  if (!provider.installed) {
    const driver = VENDOR_INSTALL_DRIVERS.find((candidate) => candidate === provider.driver);
    if (driver !== undefined) {
      return { kind: "install", command: vendorCliInstallCommand(driver, platform) };
    }
    if (provider.driver === "opencode") {
      return {
        kind: "install",
        command: "npm install -g opencode-ai@latest",
      };
    }
    return { kind: "shell", command: null };
  }

  if (
    provider.auth.status === "unauthenticated" &&
    settings !== undefined &&
    (provider.driver === "claudeAgent" || provider.driver === "codex")
  ) {
    const command = resolveOnboardingProviderLoginCommand(provider, settings, platform);
    if (command !== null) return { kind: "signIn", command };
  }

  return { kind: "shell", command: null };
}
