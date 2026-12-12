import {
  CodexFleetAccountsFile,
  codexAccountKey,
  codexIdentity,
  type CodexFleetTarget,
  type CodexFleetAccount,
  type CodexFleetIdentity,
} from "@t3tools/contracts";
import {
  GitHubRepoWriteError,
  readGitHubRepoFile,
  writeGitHubRepoFile,
} from "@t3tools/shared/mtalk/githubApp";
import * as Schema from "effect/Schema";

const filePath = "codex-accounts.json";
type Repo = { readonly accessToken: string; readonly owner: string; readonly repo: string };
const decode = Schema.decodeUnknownSync(CodexFleetAccountsFile, { onExcessProperty: "error" });
const isRepoWriteError = Schema.is(GitHubRepoWriteError);

export interface CodexRosterChange {
  readonly identity: CodexFleetIdentity;
  readonly previous: CodexFleetAccount | null;
  readonly targets: readonly CodexFleetTarget[];
  readonly savedAt: string;
}

async function read(repo: Repo, transport: typeof fetch) {
  const record = await readGitHubRepoFile({ ...repo, filePath }, transport);
  if (!record) return { sha: null, accounts: [] };
  const { accounts } = decode(JSON.parse(record.content));
  return { sha: record.sha, accounts };
}

export async function syncCodexAccounts(
  repo: Repo,
  transport: typeof fetch,
  change?: CodexRosterChange,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { sha, accounts } = await read(repo, transport);
    if (!change) return accounts;
    const key = codexAccountKey(change.identity);
    const current = accounts.find((account) => codexAccountKey(account) === key);
    if (JSON.stringify(current ?? null) !== JSON.stringify(change.previous)) {
      throw new Error("The account targets changed. Refresh and try again.");
    }
    const next = accounts.filter((account) => account !== current);
    if (change.targets.length) {
      next.push({ ...codexIdentity(current ?? change.identity), targets: change.targets });
    }
    const file = decode({ version: 1, savedAt: change.savedAt, accounts: next });
    try {
      await writeGitHubRepoFile(
        {
          ...repo,
          filePath,
          sha,
          content: JSON.stringify(file, null, 2) + "\n",
          message: "chore(mtalk): save Codex account targets",
        },
        transport,
      );
      return file.accounts;
    } catch (error) {
      if (!isRepoWriteError(error) || (error.status !== 409 && error.status !== 422)) throw error;
    }
  }
  throw new Error("Saving Codex account targets failed after conflict retries.");
}
