import { repositoryGroupingKeyOf, type RepositoryIdentity } from "@t3tools/contracts";
import { canonicalRepositoryPath, parseGitRemoteRepository } from "@t3tools/shared/git";

/** GitHub keeps legacy owner/repo keys; other forges retain their host. */
export function normalizeRepoIdentifier(raw: string): string | null {
  const key = repoKey(raw);
  // The last segment names the clone folder, so "." or ".." would leave the clone root.
  return key?.split("/").some((segment) => segment === "." || segment === "..") ? null : key;
}

function repoKey(raw: string): string | null {
  const remote = parseGitRemoteRepository(raw);
  if (remote) return remote.host === "github.com" ? remote.path : `${remote.host}/${remote.path}`;
  const plain = raw
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "");
  if (!/^[a-z0-9._%~()!*'-]+(?:\/[a-z0-9._%~()!*'-]+)+$/i.test(plain)) return null;
  const canonical = canonicalRepositoryPath(plain);
  return canonical.startsWith("github.com/") ? canonical.slice("github.com/".length) : canonical;
}

export function fleetRepositoryIdentity(identity: RepositoryIdentity | null) {
  return {
    repository: identity ? normalizeRepoIdentifier(repositoryGroupingKeyOf(identity)) : null,
    remoteUrl: identity?.origin?.remoteUrl ?? identity?.locator.remoteUrl ?? null,
  };
}

export function defaultRemoteUrlForRepo(repository: string): string {
  const key = normalizeRepoIdentifier(repository) ?? repository;
  return `https://${key.split("/").length === 2 ? `github.com/${key}` : key}.git`;
}
