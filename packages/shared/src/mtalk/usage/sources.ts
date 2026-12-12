import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";
import { codexAccountKey, type CodexFleetIdentity } from "@t3tools/contracts";

// A pending session is visible to hub readers who cannot read the private fleet roster.
export function codexSignInRef(identity: CodexFleetIdentity, hubRevision: string) {
  return Hex.encode(
    sha256(new TextEncoder().encode(JSON.stringify([hubRevision, codexAccountKey(identity)]))),
  );
}

export function normalizedUsageHubUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    if (url.hostname === "localhost" || url.hostname === "[::1]") url.hostname = "127.0.0.1";
    return `${url.origin}${url.pathname.replace(/(?:\/management\.html)?\/*$/i, "")}`;
  } catch {
    return value.trim().replace(/\/+$/, "");
  }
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
