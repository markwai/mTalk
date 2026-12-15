import type { UsageLimitSourceConfig } from "@t3tools/contracts";
import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";
import { codexAccountKey, type CodexFleetIdentity } from "@t3tools/contracts";

// A pending session is visible to hub readers who cannot read the private fleet roster.
export function codexSignInRef(identity: CodexFleetIdentity, hubRevision: string) {
  return Hex.encode(
    sha256(new TextEncoder().encode(JSON.stringify([hubRevision, codexAccountKey(identity)]))),
  );
}

// Match the specific addresses covered by the server's listener ownership check.
export function isUsageLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

// Distinct listeners can own the same port. Preserve the host for readings and writes.
export const hubEndpoint = (url: URL) =>
  `${url.origin}${url.pathname.replace(/(\/management\.html)?\/*$/i, "")}`;

export function normalizedUsageHubUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    if (isUsageLoopbackHost(url.hostname)) url.hostname = "127.0.0.1";
    return hubEndpoint(url);
  } catch {
    return value.trim().replace(/\/+$/, "");
  }
}

export function introducesDuplicateUsageHub(
  current: Readonly<Record<string, UsageLimitSourceConfig>>,
  next: Readonly<Record<string, UsageLimitSourceConfig>>,
): boolean {
  const seen = new Set<string>();
  const newlyAssigned = new Set<string>();
  for (const [id, source] of Object.entries(next)) {
    if (source.kind !== "cliproxy") continue;
    const endpoint = normalizedUsageHubUrl(source.url);
    const old = current[id];
    if (old?.kind !== "cliproxy" || normalizedUsageHubUrl(old.url) !== endpoint) {
      newlyAssigned.add(endpoint);
    }
    // Existing duplicates can still be edited or removed, regardless of entry order.
    if (seen.has(endpoint) && newlyAssigned.has(endpoint)) return true;
    seen.add(endpoint);
  }
  return false;
}

export function usageHubOriginsMatch(left: string, right: string): boolean {
  try {
    return (
      normalizedUsageHubUrl(new URL(left).origin) === normalizedUsageHubUrl(new URL(right).origin)
    );
  } catch {
    return false;
  }
}

/** References must never be transmitted over an unencrypted remote connection. */
export function validUsageAddress(value: string, credentialed: boolean) {
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && (!credentialed || isUsageLoopbackHost(url.hostname))))
    );
  } catch {
    return false;
  }
}

// Only an anonymous URL can identify a shared reading. A token or query can scope the dataset.
export function publicUsageEndpoint(config: UsageLimitSourceConfig) {
  if (config.kind !== "http" || config.managementKey !== "" || config.managementKeyFile) return;
  const url = URL.parse(config.url);
  if (
    !url ||
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return;
  return `${url.origin}${url.pathname}`;
}

export function sameSource(
  a: UsageLimitSourceConfig | undefined,
  b: UsageLimitSourceConfig | undefined,
) {
  if (!a || !b) return a === b;
  return (
    a.kind === b.kind &&
    a.label === b.label &&
    a.enabled === b.enabled &&
    a.url === b.url &&
    a.managementKeyFile === b.managementKeyFile &&
    JSON.stringify(a.managementKey) === JSON.stringify(b.managementKey)
  );
}
