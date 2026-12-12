import { FleetSettingEntry } from "@t3tools/contracts";
import {
  GitHubRepoWriteError,
  readGitHubRepoFile,
  writeGitHubRepoFile,
} from "@t3tools/shared/mtalk/githubApp";
import { mergeFleetServerMaps } from "@t3tools/shared/mtalk/fleetSettings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const isRepoWriteError = Schema.is(GitHubRepoWriteError);
const decodeEntry = Schema.decodeUnknownOption(FleetSettingEntry);

export type FleetSettingsRepo = {
  readonly accessToken: string;
  readonly owner: string;
  readonly repo: string;
};

export const FLEET_SETTINGS_FILE_PATH = "fleet-settings.json";
const FLEET_SETTINGS_COMMIT_MESSAGE = "chore(mtalk): sync fleet settings";
const MAX_WRITE_ATTEMPTS = 4;

export interface ParsedFleetSettingsDoc {
  readonly version: 1;
  readonly server: Record<string, FleetSettingEntry>;
  /** Unknown top-level keys (`client`, `keybindings`, future fields) preserved verbatim. */
  readonly extraTopLevel: Record<string, unknown>;
}

export interface FleetSettingsFileRead {
  readonly exists: boolean;
  readonly sha: string | null;
  readonly doc: ParsedFleetSettingsDoc;
}

export type FleetSettingsFileWriteResult =
  | {
      readonly status: "saved";
      readonly sha: string | null;
      readonly doc: ParsedFleetSettingsDoc;
      readonly written: boolean;
    }
  | {
      readonly status: "raced-with-existing";
      readonly existing: FleetSettingsFileRead;
    }
  | {
      readonly status: "aborted-fence";
    };

function emptyDoc(): ParsedFleetSettingsDoc {
  return { version: 1, server: {}, extraTopLevel: {} };
}

export function parseFleetSettingsFileContent(content: string): ParsedFleetSettingsDoc | null {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return null;

  const extraTopLevel: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === "version" || key === "server") continue;
    extraTopLevel[key] = value;
  }

  const server: Record<string, FleetSettingEntry> = {};
  if (obj.server !== undefined) {
    if (obj.server === null || typeof obj.server !== "object" || Array.isArray(obj.server)) {
      return null;
    }
    for (const [key, rawEntry] of Object.entries(obj.server as Record<string, unknown>)) {
      const decoded = decodeEntry(rawEntry);
      if (Option.isSome(decoded)) {
        server[key] = decoded.value;
      }
    }
  }

  return { version: 1, server, extraTopLevel };
}

export function serializeFleetSettingsDoc(doc: ParsedFleetSettingsDoc): string {
  const sortedServer = Object.fromEntries(
    Object.entries(doc.server).sort(([a], [b]) => a.localeCompare(b)),
  );
  const out: Record<string, unknown> = {
    version: 1,
    server: sortedServer,
    ...doc.extraTopLevel,
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

export async function readFleetSettingsFile(
  repo: FleetSettingsRepo,
  fetchImpl: typeof fetch = fetch,
): Promise<FleetSettingsFileRead> {
  const file = await readGitHubRepoFile({ ...repo, filePath: FLEET_SETTINGS_FILE_PATH }, fetchImpl);
  if (!file) {
    return { exists: false, sha: null, doc: emptyDoc() };
  }
  const parsed = parseFleetSettingsFileContent(file.content);
  if (!parsed) {
    throw new Error(`Invalid ${FLEET_SETTINGS_FILE_PATH} format in ${repo.owner}/${repo.repo}.`);
  }
  return { exists: true, sha: file.sha, doc: parsed };
}

/**
 * Read-merge-writes `pending` into `fleet-settings.json` (up to 3 conflict retries), preserving
 * unknown top-level namespaces and never re-stamping timestamps. With `seedOnlyIfMissing`, returns
 * `raced-with-existing` if another Mac creates the file first.
 */
export async function saveFleetSettingsFile(
  repo: FleetSettingsRepo,
  pending: Readonly<Record<string, FleetSettingEntry>>,
  options?: {
    readonly seedOnlyIfMissing?: boolean;
    readonly initialRead?: FleetSettingsFileRead;
    readonly beforeWrite?: () => Promise<boolean>;
    /** Revalidates which pending entries are still eligible (e.g. not overridden) before each PUT. */
    readonly filterPendingBeforeWrite?: (
      currentPending: Readonly<Record<string, FleetSettingEntry>>,
    ) => Promise<Readonly<Record<string, FleetSettingEntry>> | null>;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<FleetSettingsFileWriteResult> {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const current =
      attempt === 0 && options?.initialRead
        ? options.initialRead
        : await readFleetSettingsFile(repo, fetchImpl);
    if (options?.seedOnlyIfMissing && current.exists) {
      return { status: "raced-with-existing", existing: current };
    }
    if (options?.beforeWrite && !(await options.beforeWrite())) {
      return { status: "aborted-fence" };
    }
    const effectivePending = options?.filterPendingBeforeWrite
      ? await options.filterPendingBeforeWrite(pending)
      : pending;
    if (effectivePending === null) {
      return { status: "aborted-fence" };
    }
    const { merged, changed } = mergeFleetServerMaps(current.doc.server, effectivePending);
    if (!changed && current.exists) {
      return {
        status: "saved",
        sha: current.sha,
        doc: current.doc,
        written: false,
      };
    }
    if (Object.keys(effectivePending).length === 0) {
      return {
        status: "saved",
        sha: current.sha,
        doc: current.doc,
        written: false,
      };
    }
    const nextDoc: ParsedFleetSettingsDoc = {
      version: 1,
      server: merged,
      extraTopLevel: current.doc.extraTopLevel,
    };
    try {
      const writeResult = await writeGitHubRepoFile(
        {
          ...repo,
          filePath: FLEET_SETTINGS_FILE_PATH,
          sha: current.sha,
          content: serializeFleetSettingsDoc(nextDoc),
          message: FLEET_SETTINGS_COMMIT_MESSAGE,
        },
        fetchImpl,
      );
      return {
        status: "saved",
        sha: writeResult ?? current.sha,
        doc: nextDoc,
        written: true,
      };
    } catch (error) {
      if (
        attempt + 1 < MAX_WRITE_ATTEMPTS &&
        isRepoWriteError(error) &&
        (error.status === 409 || error.status === 422)
      ) {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Saving ${FLEET_SETTINGS_FILE_PATH} failed after retries.`);
}
