import { decodeUsageHostChoice, type UsageHostChoice } from "@t3tools/contracts";
import {
  GitHubRepoWriteError,
  readGitHubRepoFile,
  writeGitHubRepoFile,
} from "@t3tools/shared/mtalk/githubApp";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

const isRepoWriteError = Schema.is(GitHubRepoWriteError);
type Repo = { readonly accessToken: string; readonly owner: string; readonly repo: string };

export function usageHostRecord(
  environmentId: UsageHostChoice["environmentId"],
  label: string | null,
  savedAt: string,
  automatic?: boolean,
): UsageHostChoice {
  return {
    version: 1,
    environmentId,
    label,
    savedAt,
    ...(automatic === true ? { automatic: true } : {}),
  };
}
function decode(content: string): UsageHostChoice | null {
  try {
    return Option.getOrNull(decodeUsageHostChoice(JSON.parse(content)));
  } catch {
    return null;
  }
}
// The usage host and the search host are both fleet-wide choices, each in its own file so a
// sync of one never rewrites the other.
const hostFiles = {
  usage: { filePath: "usage-host.json", message: "chore(mtalk): save usage host" },
  search: { filePath: "search-host.json", message: "chore(mtalk): save search host" },
} as const;
export type HostFileKind = keyof typeof hostFiles;

export async function readHostFile(
  kind: HostFileKind,
  input: Repo,
  fetchImpl: typeof fetch = fetch,
) {
  const file = await readGitHubRepoFile(
    { ...input, filePath: hostFiles[kind].filePath },
    fetchImpl,
  );
  return file ? decode(file.content) : null;
}
export const readUsageHost = (input: Repo, fetchImpl: typeof fetch = fetch) =>
  readHostFile("usage", input, fetchImpl);
export const saveUsageHost = (
  input: Repo,
  choice: UsageHostChoice,
  fetchImpl: typeof fetch = fetch,
) => saveHostFile("usage", input, choice, fetchImpl);

export async function saveHostFile(
  kind: HostFileKind,
  input: Repo,
  choice: UsageHostChoice,
  fetchImpl: typeof fetch = fetch,
  options?: { readonly shouldReplace?: (previous: UsageHostChoice | null) => boolean },
): Promise<UsageHostChoice> {
  const { filePath, message } = hostFiles[kind];
  for (let attempt = 0; attempt < 2; attempt++) {
    const file = await readGitHubRepoFile({ ...input, filePath }, fetchImpl);
    const previous = file ? decode(file.content) : null;
    if (options?.shouldReplace && !options.shouldReplace(previous) && previous !== null) {
      return previous;
    }
    // A successful retry is a later save even if the writer's clock is behind.
    const savedAt = DateTime.formatIso(
      DateTime.makeUnsafe(
        Math.max(Date.parse(choice.savedAt), previous ? Date.parse(previous.savedAt) + 1 : 0),
      ),
    );
    const next = { ...choice, savedAt };
    try {
      await writeGitHubRepoFile(
        {
          ...input,
          filePath,
          sha: file?.sha ?? null,
          content: `${JSON.stringify(next, null, 2)}\n`,
          message,
        },
        fetchImpl,
      );
      return next;
    } catch (error) {
      if (
        attempt === 0 &&
        isRepoWriteError(error) &&
        (error.status === 409 || error.status === 422)
      )
        continue;
      throw error;
    }
  }
  throw new Error(`Saving ${filePath} failed.`);
}
