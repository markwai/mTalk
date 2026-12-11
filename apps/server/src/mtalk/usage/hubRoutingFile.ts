import { decodeHubRoutingPolicy, type HubRoutingPolicy } from "@t3tools/contracts";
import {
  GitHubRepoWriteError,
  readGitHubRepoFile,
  writeGitHubRepoFile,
} from "@t3tools/shared/mtalk/githubApp";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const isRepoWriteError = Schema.is(GitHubRepoWriteError);
type Repo = { readonly accessToken: string; readonly owner: string; readonly repo: string };

const HUB_ROUTING_FILE_PATH = "hub-routing.json";
const HUB_ROUTING_COMMIT_MESSAGE = "chore(mtalk): save hub routing policy";

function decode(content: string): HubRoutingPolicy | null {
  try {
    return Option.getOrNull(decodeHubRoutingPolicy(JSON.parse(content)));
  } catch {
    return null;
  }
}

export function newerHubRoutingPolicy(
  left: HubRoutingPolicy | null,
  right: HubRoutingPolicy | null,
): HubRoutingPolicy | null {
  if (!left) return right;
  if (!right) return left;
  return Date.parse(right.savedAt) > Date.parse(left.savedAt) ? right : left;
}

export async function readHubRoutingFile(
  input: Repo,
  fetchImpl: typeof fetch = fetch,
): Promise<HubRoutingPolicy | null> {
  const file = await readGitHubRepoFile({ ...input, filePath: HUB_ROUTING_FILE_PATH }, fetchImpl);
  return file ? decode(file.content) : null;
}

export async function saveHubRoutingFile(
  input: Repo,
  policy: HubRoutingPolicy,
  fetchImpl: typeof fetch = fetch,
): Promise<HubRoutingPolicy> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const file = await readGitHubRepoFile({ ...input, filePath: HUB_ROUTING_FILE_PATH }, fetchImpl);
    const previous = file ? decode(file.content) : null;
    const savedAt = DateTime.formatIso(
      DateTime.makeUnsafe(
        Math.max(Date.parse(policy.savedAt), previous ? Date.parse(previous.savedAt) + 1 : 0),
      ),
    );
    const next: HubRoutingPolicy = { ...policy, savedAt };
    try {
      await writeGitHubRepoFile(
        {
          ...input,
          filePath: HUB_ROUTING_FILE_PATH,
          sha: file?.sha ?? null,
          content: `${JSON.stringify(next, null, 2)}\n`,
          message: HUB_ROUTING_COMMIT_MESSAGE,
        },
        fetchImpl,
      );
      return next;
    } catch (error) {
      if (
        attempt === 0 &&
        isRepoWriteError(error) &&
        (error.status === 409 || error.status === 422)
      ) {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Saving ${HUB_ROUTING_FILE_PATH} failed.`);
}
