import type { RepositoryIdentity } from "@t3tools/contracts";
import { canonicalRepositoryPath, parseGitRemoteRepository } from "@t3tools/shared/git";

/** Legacy owner/repo inputs name GitHub; canonical keys retain the forge host. */
export function normalizeRepoIdentifier(raw: string): string | null {
  const remote = parseGitRemoteRepository(raw);
  if (remote) return `${remote.host}/${remote.path}`;
  const plain = raw
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "");
  if (!/^[a-z0-9._-]+(?:\/[a-z0-9._-]+)+$/i.test(plain)) return null;
  return canonicalRepositoryPath(plain.split("/").length === 2 ? `github.com/${plain}` : plain);
}

export function fleetRepositoryIdentity(identity: RepositoryIdentity | null) {
  const repository = identity?.origin ?? identity;
  return {
    repository: repository ? normalizeRepoIdentifier(repository.canonicalKey) : null,
    remoteUrl: identity?.origin?.remoteUrl ?? identity?.locator.remoteUrl ?? null,
  };
}

export function defaultRemoteUrlForRepo(repository: string): string {
  return `https://${normalizeRepoIdentifier(repository) ?? repository}.git`;
}
