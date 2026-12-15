import { normalizedUsageHubUrl, validUsageAddress } from "@t3tools/shared/mtalk/usage/sources";
import {
  type UnifiedSettings,
  type UsageLimitSourceConfig,
  UsageLimitSourceId,
} from "@t3tools/contracts";

export function sourceIdFromUrl(
  url: string,
  sources: UnifiedSettings["usageLimitSources"],
  kind: "http" | "cliproxy" = "cliproxy",
): UsageLimitSourceId {
  const saved = Object.entries(sources).find(
    ([, source]) =>
      source.kind === kind &&
      (kind === "cliproxy"
        ? normalizedUsageHubUrl(source.url) === normalizedUsageHubUrl(url)
        : source.url === url),
  );
  if (saved) return UsageLimitSourceId.make(saved[0]);
  let host = url;
  try {
    host = new URL(url).host;
  } catch {}
  const slug = host
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // Settings merge by ID, so adding a different hub must not replace an existing entry.
  const base = `${kind}-${slug || "source"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return UsageLimitSourceId.make(id);
}

export function usageSourceDraft(input: {
  readonly kind: "cliproxy" | "http";
  readonly id?: UsageLimitSourceId | undefined;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly address: string;
  readonly label: string;
  readonly file: string;
  readonly managementKey: UsageLimitSourceConfig["managementKey"];
  readonly keep: boolean;
}) {
  const { kind, sources } = input;
  const url = input.address.trim();
  const label = input.label.trim();
  const file = input.file.trim();
  const existing = input.id ? sources[input.id] : undefined;
  const match =
    input.id && existing?.kind === kind && existing.url === url
      ? input.id
      : sourceIdFromUrl(url, sources, kind);
  if (sources[match] && match !== input.id) return null;
  const id = input.id ?? match;
  const keep = input.keep && existing !== undefined;
  if (keep && existing.url !== url) return null;
  const managementKey = keep ? existing.managementKey : file ? "" : input.managementKey;
  const managementKeyFile = keep ? existing.managementKeyFile : file;
  if (
    !validUsageAddress(url, (!keep && !!managementKey) || !!managementKeyFile) ||
    (managementKeyFile && !managementKeyFile.startsWith("/")) ||
    (kind === "cliproxy" && !managementKey && !managementKeyFile)
  )
    return null;
  const source: UsageLimitSourceConfig = {
    kind,
    url,
    enabled: existing?.enabled ?? true,
    managementKey,
    ...(managementKeyFile ? { managementKeyFile } : {}),
    ...(label ? { label } : {}),
  };
  return { usageLimitSources: { [id]: source } };
}
