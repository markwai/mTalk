import { LEGACY_CLONE_ROOT } from "@t3tools/shared/legacyIdentity";
import { DEFAULT_CLONE_ROOT } from "@t3tools/shared/productIdentity";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous SQLite store outside Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous SQLite store outside Effect runtime.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type FleetConfig,
  type FleetListReposResult,
  type FleetConfigPatch,
  type FleetFeedItem,
  type FleetFeedCursor,
  type FleetFeedQuery,
  type FleetFeedPayload,
  type FleetFeedRepo,
  type FleetFeedThread,
  type FleetPeerStatus,
  type FleetRepoEntry,
  type FleetSearchInput,
  type FleetSearchMatch,
  type FleetSearchSource,
  type FleetStatusResult,
  type FleetUpsertRepoInput,
} from "@t3tools/contracts";

import { defaultRemoteUrlForRepo, normalizeRepoIdentifier } from "./FleetRepository.ts";

const THREAD_BYTES = `128 + length(CAST(json_array(t.thread_id, t.project_id,
  t.project_title, t.repository, t.title, t.branch, t.created_at, t.updated_at) AS BLOB))`;
const ITEM_BYTES = `128 + length(CAST(json_array(i.item_id, i.thread_id, i.source,
  i.text, i.created_at, i.updated_at) AS BLOB))`;
const FTS_BYTES = `192 + length(CAST(json_array(f.title, f.text, f.project_title,
  f.repository, f.machine_label, f.thread_id, f.item_id, f.source) AS BLOB))`;

export const DEFAULT_MAX_MIRROR_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_SYNC_INTERVAL_SECONDS = 60;
export { DEFAULT_CLONE_ROOT, LEGACY_CLONE_ROOT };
export const resolveDefaultCloneRoot = (legacyRootExists: boolean) =>
  legacyRootExists ? LEGACY_CLONE_ROOT : DEFAULT_CLONE_ROOT;
export const defaultCloneRoot = (homeDir = NodeOS.homedir()) =>
  resolveDefaultCloneRoot(NodeFS.existsSync(NodePath.join(homeDir, LEGACY_CLONE_ROOT.slice(2))));

export const DEFAULT_FLEET_CONFIG: FleetConfig = {
  maxMirrorBytes: DEFAULT_MAX_MIRROR_BYTES,
  defaultCloneRoot: DEFAULT_CLONE_ROOT,
  syncIntervalSeconds: DEFAULT_SYNC_INTERVAL_SECONDS,
  repoOverrides: [],
};

export function expandHomeDir(inputPath: string): string {
  if (inputPath === "~") return NodeOS.homedir();
  if (inputPath.startsWith("~/")) {
    return NodePath.join(NodeOS.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

/** Escape a user query into a safe FTS5 MATCH expression supporting prefix matching. */
export function buildSafeFtsQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'`*():^~[\]{}]/g, "").trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"*`).join(" AND ");
}

function makeSnippet(text: string, query: string, maxLen = 220): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const firstTerm = query.trim().toLowerCase().split(/\s+/).find(Boolean);
  if (!firstTerm) return `${clean.slice(0, maxLen - 1)}…`;
  const idx = clean.toLowerCase().indexOf(firstTerm);
  if (idx < 0) return `${clean.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, idx - Math.floor(maxLen / 3));
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

function legacyFeedCursor(
  since: string | null,
  threadTimes: ReadonlyArray<string>,
  itemTimes: ReadonlyArray<string>,
  limit: number,
): string | null {
  const ends = [threadTimes.at(-1), itemTimes.at(-1)]
    .filter((s): s is string => s !== undefined)
    .sort();
  const fullEnds = [
    threadTimes.length >= limit ? threadTimes.at(-1) : undefined,
    itemTimes.length >= limit * 4 ? itemTimes.at(-1) : undefined,
  ];
  if (fullEnds.every((end) => end === undefined)) return ends.at(-1) ?? since;
  const cutoff = ends[0];
  if (!cutoff) return since;
  // A legacy timestamp cursor cannot drain a tie larger than a page. Keep its boundary
  // pending for the upgraded peer rather than silently skipping unseen rows at that time.
  return fullEnds.includes(cutoff)
    ? ([...threadTimes, ...itemTimes]
        .filter((time) => time < cutoff)
        .sort()
        .at(-1) ?? since)
    : cutoff;
}

export class FleetIndexDb {
  readonly dbPath: string;
  readonly #db: NodeSqlite.DatabaseSync;
  readonly #defaultCloneRoot: string;

  constructor(dbPath: string, options?: { readonly defaultCloneRoot?: string }) {
    this.dbPath = dbPath;
    this.#defaultCloneRoot = options?.defaultCloneRoot ?? DEFAULT_CLONE_ROOT;
    if (dbPath !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
    }
    this.#db = new NodeSqlite.DatabaseSync(dbPath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.#migrate();
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS fleet_feed_cursors (
        environment_id TEXT PRIMARY KEY,
        thread_cursor TEXT,
        item_cursor TEXT
      );
      CREATE TABLE IF NOT EXISTS fleet_config (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_peers (
        environment_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        reachable INTEGER NOT NULL DEFAULT 1,
        is_local INTEGER NOT NULL DEFAULT 0,
        last_synced_at TEXT,
        last_error TEXT,
        cursor_updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS fleet_threads (
        environment_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        project_title TEXT NOT NULL,
        repository TEXT,
        title TEXT NOT NULL,
        branch TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        settled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (environment_id, thread_id)
      );
      CREATE INDEX IF NOT EXISTS fleet_threads_updated_idx
        ON fleet_threads (environment_id, updated_at);

      CREATE TABLE IF NOT EXISTS fleet_items (
        environment_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        source TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (environment_id, item_id)
      );
      CREATE INDEX IF NOT EXISTS fleet_items_thread_idx
        ON fleet_items (environment_id, thread_id);
      CREATE INDEX IF NOT EXISTS fleet_items_updated_idx
        ON fleet_items (environment_id, updated_at);

      CREATE VIRTUAL TABLE IF NOT EXISTS fleet_items_fts USING fts5(
        title,
        text,
        project_title,
        repository,
        machine_label,
        environment_id UNINDEXED,
        thread_id UNINDEXED,
        item_id UNINDEXED,
        source UNINDEXED,
        tokenize = 'unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS fleet_fts_map (
        environment_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        fts_rowid INTEGER NOT NULL,
        PRIMARY KEY (environment_id, item_id)
      );

      CREATE TABLE IF NOT EXISTS fleet_repos (
        repository TEXT PRIMARY KEY,
        remote_url TEXT,
        title TEXT NOT NULL,
        default_branch TEXT,
        dir TEXT,
        path TEXT,
        skip INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        manual INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS fleet_repo_presence (
        repository TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (environment_id, project_id)
      );
    `);
    const repoColumns = this.#db.prepare("PRAGMA table_info(fleet_repos)").all() as Array<{
      name: string;
    }>;
    if (!repoColumns.some((column) => column.name === "manual")) {
      // Legacy rows didn't record provenance; conservatively keep all existing entries as manual
      // so name-only hand-saved repos survive dropping a peer after upgrade.
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        this.#db.exec(`
          ALTER TABLE fleet_repos ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
          UPDATE fleet_repos SET manual = 1;
        `);
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    }
    const columns = this.#db.prepare("PRAGMA table_info(fleet_threads)").all();
    if (!columns.some((c) => c.name === "workstream_lead"))
      this.#db.exec(
        "ALTER TABLE fleet_threads ADD COLUMN workstream_lead INTEGER NOT NULL DEFAULT 0",
      );
    const migrated = this.#db.prepare("SELECT 1 FROM fleet_config WHERE key = 'paging_v2'").get();
    if (!migrated) {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        // Old shared cursors may have skipped remote rows; keep the local cursor to avoid a full replay.
        this.#db.exec("UPDATE fleet_peers SET cursor_updated_at = NULL WHERE is_local = 0");
        // Drop old auto-discovered repo rows (which had presence rows and no manual fields, and
        // may have keyed forks to upstream) while preserving manual overrides and presence-free
        // name-only catalog saves. The next local scan and peer pulls rebuild discovered rows.
        this.#db.exec(`
          DELETE FROM fleet_repos
          WHERE dir IS NULL
            AND path IS NULL
            AND skip = 0
            AND EXISTS (
              SELECT 1 FROM fleet_repo_presence p WHERE p.repository = fleet_repos.repository
            )
        `);
        this.#db.exec("DELETE FROM fleet_repo_presence");
        const manualRepos = this.#db.prepare("SELECT * FROM fleet_repos").all() as Array<{
          repository: string;
          remote_url: string | null;
          title: string;
          default_branch: string | null;
          dir: string | null;
          path: string | null;
          skip: number;
          updated_at: string;
        }>;
        for (const repo of manualRepos) {
          const key = normalizeRepoIdentifier(repo.remote_url ?? repo.repository);
          if (!key || key === repo.repository || normalizeRepoIdentifier(key) !== key) continue;
          this.upsertCatalogRepo(
            {
              repository: key,
              remoteUrl: repo.remote_url,
              title: repo.title,
              defaultBranch: repo.default_branch,
              dir: repo.dir,
              path: repo.path,
              skip: repo.skip === 1,
            },
            repo.updated_at,
          );
          this.#db.prepare("DELETE FROM fleet_repos WHERE repository = ?").run(repo.repository);
        }
        this.#db
          .prepare("INSERT INTO fleet_config (key, value_json) VALUES ('paging_v2', 'true')")
          .run();
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    }
    const parityMigrated = this.#db
      .prepare("SELECT 1 FROM fleet_config WHERE key = 'project_parity_v1'")
      .get();
    if (!parityMigrated) {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        this.#db.exec(`
          ALTER TABLE fleet_repo_presence RENAME TO fleet_repo_presence_old;
          CREATE TABLE fleet_repo_presence (
            repository TEXT NOT NULL,
            environment_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (environment_id, project_id)
          );
          INSERT OR REPLACE INTO fleet_repo_presence
            SELECT repository, environment_id, project_id, workspace_root, updated_at
            FROM fleet_repo_presence_old ORDER BY updated_at;
          DROP TABLE fleet_repo_presence_old;
        `);
        const githubRepos = this.#db
          .prepare("SELECT repository FROM fleet_repos WHERE repository LIKE 'github.com/%'")
          .all() as Array<{ repository: string }>;
        for (const { repository } of githubRepos) {
          const key = normalizeRepoIdentifier(repository);
          if (!key) continue;
          this.#db
            .prepare(`
            INSERT INTO fleet_repos SELECT ?1, remote_url, title, default_branch, dir, path, skip, updated_at, manual
            FROM fleet_repos WHERE repository = ?2
            ON CONFLICT(repository) DO UPDATE SET
              remote_url = COALESCE(fleet_repos.remote_url, excluded.remote_url),
              default_branch = COALESCE(fleet_repos.default_branch, excluded.default_branch),
              dir = COALESCE(fleet_repos.dir, excluded.dir),
              path = COALESCE(fleet_repos.path, excluded.path),
              skip = MAX(fleet_repos.skip, excluded.skip),
              manual = MAX(fleet_repos.manual, excluded.manual)
          `)
            .run(key, repository);
          this.#db.prepare("DELETE FROM fleet_repos WHERE repository = ?").run(repository);
        }
        for (const table of ["fleet_repo_presence", "fleet_threads", "fleet_items_fts"]) {
          this.#db.exec(
            `UPDATE ${table} SET repository = substr(repository, 12) WHERE repository LIKE 'github.com/%'`,
          );
        }
        this.#db
          .prepare(
            "INSERT INTO fleet_config (key, value_json) VALUES ('project_parity_v1', 'true')",
          )
          .run();
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    }
    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS fleet_threads_page_idx ON fleet_threads (environment_id, updated_at, thread_id);
      CREATE INDEX IF NOT EXISTS fleet_items_page_idx ON fleet_items (environment_id, updated_at, item_id);
    `);
  }

  close(): void {
    this.#db.close();
  }

  getConfig(): FleetConfig {
    const row = this.#db
      .prepare("SELECT value_json FROM fleet_config WHERE key = 'config'")
      .get() as { value_json?: string } | undefined;
    if (!row?.value_json)
      return { ...DEFAULT_FLEET_CONFIG, defaultCloneRoot: this.#defaultCloneRoot };
    try {
      // Older rows also carry `mirrorRole`; the search host replaced it, so it is ignored.
      const parsed = JSON.parse(row.value_json) as Partial<FleetConfig>;
      return {
        maxMirrorBytes:
          typeof parsed.maxMirrorBytes === "number" && parsed.maxMirrorBytes >= 0
            ? parsed.maxMirrorBytes
            : DEFAULT_MAX_MIRROR_BYTES,
        defaultCloneRoot:
          typeof parsed.defaultCloneRoot === "string" && parsed.defaultCloneRoot.trim().length > 0
            ? parsed.defaultCloneRoot.trim()
            : this.#defaultCloneRoot,
        syncIntervalSeconds:
          typeof parsed.syncIntervalSeconds === "number" && parsed.syncIntervalSeconds >= 0
            ? parsed.syncIntervalSeconds
            : DEFAULT_SYNC_INTERVAL_SECONDS,
        repoOverrides: Array.isArray(parsed.repoOverrides) ? parsed.repoOverrides : [],
      };
    } catch {
      return { ...DEFAULT_FLEET_CONFIG, defaultCloneRoot: this.#defaultCloneRoot };
    }
  }

  cloneRootOverride(): string | null {
    const row = this.#db
      .prepare("SELECT value_json FROM fleet_config WHERE key = 'config'")
      .get() as { value_json: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value_json) as Partial<FleetConfig>;
      return typeof parsed.defaultCloneRoot === "string" && parsed.defaultCloneRoot.trim()
        ? parsed.defaultCloneRoot.trim()
        : null;
    } catch {
      return null;
    }
  }

  updateConfig(patch: FleetConfigPatch): FleetConfig {
    const current = this.getConfig();
    const next: FleetConfig = {
      maxMirrorBytes: patch.maxMirrorBytes ?? current.maxMirrorBytes,
      defaultCloneRoot: patch.defaultCloneRoot ?? current.defaultCloneRoot,
      syncIntervalSeconds: patch.syncIntervalSeconds ?? current.syncIntervalSeconds,
      repoOverrides: patch.repoOverrides ?? current.repoOverrides,
    };
    const { defaultCloneRoot: _defaultCloneRoot, ...withoutRoot } = next;
    const persisted =
      patch.defaultCloneRoot === null
        ? withoutRoot
        : patch.defaultCloneRoot !== undefined || this.cloneRootOverride() !== null
          ? next
          : withoutRoot;
    this.#db
      .prepare(
        `INSERT INTO fleet_config (key, value_json) VALUES ('config', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(JSON.stringify(persisted));
    return next;
  }

  getPeerCursor(environmentId: string): string | null {
    const row = this.#db
      .prepare("SELECT cursor_updated_at FROM fleet_peers WHERE environment_id = ?")
      .get(environmentId) as { cursor_updated_at?: string | null } | undefined;
    return row?.cursor_updated_at ?? null;
  }

  hasIndexedPeer(environmentId: string): boolean {
    return (
      this.#db
        .prepare(
          "SELECT 1 FROM fleet_peers WHERE environment_id = ? AND last_synced_at IS NOT NULL",
        )
        .get(environmentId) !== undefined
    );
  }

  getPeerFeedCursors(environmentId: string): Pick<FleetFeedQuery, "threadCursor" | "itemCursor"> {
    const row = this.#db
      .prepare("SELECT thread_cursor, item_cursor FROM fleet_feed_cursors WHERE environment_id = ?")
      .get(environmentId) as
      | { thread_cursor: string | null; item_cursor: string | null }
      | undefined;
    return row
      ? {
          threadCursor: row.thread_cursor
            ? (JSON.parse(row.thread_cursor) as FleetFeedCursor)
            : null,
          itemCursor: row.item_cursor ? (JSON.parse(row.item_cursor) as FleetFeedCursor) : null,
        }
      : {};
  }

  ingestPeerPage(payload: FleetFeedPayload, syncedAt: string, limit = 500): boolean {
    const separate =
      payload.threadsHasMore !== undefined &&
      payload.itemsHasMore !== undefined &&
      payload.threadCursor !== undefined &&
      payload.itemCursor !== undefined;
    const hasMore = separate
      ? payload.threadsHasMore || payload.itemsHasMore
      : payload.threads.length >= limit || payload.items.length >= limit * 4;
    let nextCursor = payload.nextCursor;
    if (!separate && hasMore) {
      nextCursor = legacyFeedCursor(
        this.getPeerCursor(payload.environmentId),
        payload.threads.map((t) => t.updatedAt),
        payload.items.map((i) => i.updatedAt),
        limit,
      );
    }
    this.ingestFeed({
      ...payload,
      isLocal: false,
      syncedAt,
      nextCursor,
      ...(separate
        ? { feedCursors: { threadCursor: payload.threadCursor, itemCursor: payload.itemCursor } }
        : {}),
    });
    return hasMore === true;
  }

  getIndexUpdatedAt(): string {
    const row = this.#db
      .prepare("SELECT MAX(last_synced_at) AS updated_at FROM fleet_peers")
      .get() as { updated_at: string | null };
    return row.updated_at ?? "1970-01-01T00:00:00.000Z";
  }

  /**
   * How far back the mirror reaches: the latest of each mirrored Mac's oldest kept row, so a small
   * Mac with old rows never hides a larger one whose older rows were evicted. Eviction drops rows
   * by `updated_at`, and `fleet_items_updated_idx` makes each per-Mac minimum an index seek.
   */
  getMirrorReachAt(environmentId?: string): string | null {
    const row = this.#db
      .prepare(
        `SELECT MAX(oldest) AS reach FROM (
           SELECT (SELECT MIN(i.updated_at) FROM fleet_items i
                   WHERE i.environment_id = p.environment_id) AS oldest
           FROM fleet_peers p
           WHERE p.is_local = 0 AND (?1 IS NULL OR p.environment_id = ?1)
         )`,
      )
      .get(environmentId ?? null) as { reach: string | null } | undefined;
    return row?.reach ?? null;
  }

  upsertPeer(input: {
    readonly environmentId: string;
    readonly label: string;
    readonly reachable: boolean;
    readonly isLocal: boolean;
    readonly lastSyncedAt?: string | null;
    readonly lastError?: string | null;
    readonly cursorUpdatedAt?: string | null;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO fleet_peers (
           environment_id, label, reachable, is_local, last_synced_at, last_error, cursor_updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id) DO UPDATE SET
           label = excluded.label,
           reachable = excluded.reachable,
           is_local = excluded.is_local,
           last_synced_at = COALESCE(excluded.last_synced_at, fleet_peers.last_synced_at),
           last_error = excluded.last_error,
           cursor_updated_at = COALESCE(excluded.cursor_updated_at, fleet_peers.cursor_updated_at)`,
      )
      .run(
        input.environmentId,
        input.label,
        input.reachable ? 1 : 0,
        input.isLocal ? 1 : 0,
        input.lastSyncedAt ?? null,
        input.lastError ?? null,
        input.cursorUpdatedAt ?? null,
      );
  }

  listMirroredPeerIds(): ReadonlyArray<string> {
    return (
      this.#db.prepare("SELECT environment_id FROM fleet_peers WHERE is_local = 0").all() as Array<{
        environment_id: string;
      }>
    ).map((row) => row.environment_id);
  }

  /** Removes everything mirrored from one Mac, cursors included, so a later pull starts over. */
  dropPeer(environmentId: string): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const droppedRepos = (
        this.#db
          .prepare("SELECT repository FROM fleet_repo_presence WHERE environment_id = ?")
          .all(environmentId) as Array<{ repository: string }>
      ).map((row) => row.repository);
      this.#db
        .prepare(
          `DELETE FROM fleet_items_fts WHERE rowid IN (
             SELECT fts_rowid FROM fleet_fts_map WHERE environment_id = ?)`,
        )
        .run(environmentId);
      for (const table of [
        "fleet_fts_map",
        "fleet_items",
        "fleet_threads",
        "fleet_repo_presence",
        "fleet_feed_cursors",
        "fleet_peers",
      ]) {
        this.#db.prepare(`DELETE FROM ${table} WHERE environment_id = ?`).run(environmentId);
      }
      // Auto-discovered repos only existed because some Mac had them cloned.
      this.#db
        .prepare(
          `DELETE FROM fleet_repos
           WHERE repository IN (${droppedRepos.map(() => "?").join(", ") || "NULL"})
             AND manual = 0 AND dir IS NULL AND path IS NULL AND skip = 0
             AND repository NOT IN (SELECT repository FROM fleet_repo_presence)`,
        )
        .run(...droppedRepos);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  dropMirroredPeers(): number {
    const ids = this.listMirroredPeerIds();
    for (const environmentId of ids) this.dropPeer(environmentId);
    return ids.length;
  }

  markPeerUnreachable(environmentId: string, label: string, errorMessage: string): void {
    this.#db
      .prepare(
        `INSERT INTO fleet_peers (
           environment_id, label, reachable, is_local, last_synced_at, last_error, cursor_updated_at
         ) VALUES (?, ?, 0, 0, NULL, ?, NULL)
         ON CONFLICT(environment_id) DO UPDATE SET
           label = COALESCE(NULLIF(excluded.label, ''), fleet_peers.label),
           reachable = 0,
           last_error = excluded.last_error`,
      )
      .run(environmentId, label, errorMessage);
  }

  ingestFeed(input: {
    readonly environmentId: string;
    readonly label: string;
    readonly isLocal: boolean;
    readonly syncedAt: string;
    readonly nextCursor: string | null;
    readonly threads: ReadonlyArray<FleetFeedThread>;
    readonly items: ReadonlyArray<FleetFeedItem>;
    readonly repos: ReadonlyArray<FleetFeedRepo>;
    readonly feedCursors?: Pick<FleetFeedQuery, "threadCursor" | "itemCursor">;
  }): { readonly threadsUpserted: number; readonly itemsUpserted: number } {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.upsertPeer({
        environmentId: input.environmentId,
        label: input.label,
        reachable: true,
        isLocal: input.isLocal,
        lastSyncedAt: input.syncedAt,
        lastError: null,
        cursorUpdatedAt: input.nextCursor,
      });

      if (!input.isLocal && !input.feedCursors) {
        this.#db
          .prepare("DELETE FROM fleet_feed_cursors WHERE environment_id = ?")
          .run(input.environmentId);
      }
      if (input.feedCursors) {
        this.#db
          .prepare(`INSERT INTO fleet_feed_cursors (environment_id, thread_cursor, item_cursor)
          VALUES (?, ?, ?) ON CONFLICT(environment_id) DO UPDATE SET
          thread_cursor = excluded.thread_cursor, item_cursor = excluded.item_cursor`)
          .run(
            input.environmentId,
            JSON.stringify(input.feedCursors.threadCursor ?? null),
            JSON.stringify(input.feedCursors.itemCursor ?? null),
          );
      }

      const upsertThreadStmt = this.#db.prepare(`
        INSERT INTO fleet_threads (
          environment_id, thread_id, project_id, project_title, repository,
          title, branch, archived, settled, created_at, updated_at, workstream_lead
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(environment_id, thread_id) DO UPDATE SET
          project_id = excluded.project_id,
          project_title = excluded.project_title,
          repository = excluded.repository,
          title = excluded.title,
          branch = excluded.branch,
          workstream_lead = excluded.workstream_lead,
          archived = excluded.archived,
          settled = excluded.settled,
          updated_at = excluded.updated_at
      `);

      const lookupFtsRowIdStmt = this.#db.prepare(
        "SELECT fts_rowid FROM fleet_fts_map WHERE environment_id = ? AND item_id = ?",
      );
      const deleteFtsByRowIdStmt = this.#db.prepare("DELETE FROM fleet_items_fts WHERE rowid = ?");
      const insertFtsItemStmt = this.#db.prepare(`
        INSERT INTO fleet_items_fts (
          title, text, project_title, repository, machine_label,
          environment_id, thread_id, item_id, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const upsertFtsMapStmt = this.#db.prepare(`
        INSERT INTO fleet_fts_map (environment_id, item_id, fts_rowid)
        VALUES (?, ?, ?)
        ON CONFLICT(environment_id, item_id) DO UPDATE SET fts_rowid = excluded.fts_rowid
      `);

      const replaceFtsRow = (
        title: string,
        text: string,
        projectTitle: string,
        repository: string,
        machineLabel: string,
        environmentId: string,
        threadId: string,
        itemId: string,
        source: string,
      ) => {
        const prev = lookupFtsRowIdStmt.get(environmentId, itemId) as
          | { fts_rowid?: number }
          | undefined;
        if (prev?.fts_rowid !== undefined) {
          deleteFtsByRowIdStmt.run(prev.fts_rowid);
        }
        const inserted = insertFtsItemStmt.run(
          title,
          text,
          projectTitle,
          repository,
          machineLabel,
          environmentId,
          threadId,
          itemId,
          source,
        );
        upsertFtsMapStmt.run(environmentId, itemId, Number(inserted.lastInsertRowid));
      };

      const threadMeta = new Map<
        string,
        { title: string; projectTitle: string; repository: string }
      >();

      const refreshThreadFts = this.#db
        .prepare(`UPDATE fleet_items_fts SET title = ?1, project_title = ?2, repository = ?3, machine_label = ?4
          WHERE rowid IN (SELECT m.fts_rowid FROM fleet_items i JOIN fleet_fts_map m
            ON m.environment_id = i.environment_id AND m.item_id = i.item_id
            WHERE i.environment_id = ?5 AND i.thread_id = ?6)
            AND (title IS NOT ?1 OR project_title IS NOT ?2 OR repository IS NOT ?3 OR machine_label IS NOT ?4)`);

      for (const t of input.threads) {
        upsertThreadStmt.run(
          input.environmentId,
          t.threadId,
          t.projectId,
          t.projectTitle,
          t.repository ? normalizeRepoIdentifier(t.repository) : null,
          t.title,
          t.branch,
          t.archived ? 1 : 0,
          t.settled ? 1 : 0,
          t.createdAt,
          t.updatedAt,
          t.workstreamLead ? 1 : 0,
        );
        threadMeta.set(t.threadId, {
          title: t.title,
          projectTitle: t.projectTitle,
          repository: t.repository ? (normalizeRepoIdentifier(t.repository) ?? "") : "",
        });
        refreshThreadFts.run(
          t.title,
          t.projectTitle,
          t.repository ? (normalizeRepoIdentifier(t.repository) ?? "") : "",
          input.label,
          input.environmentId,
          t.threadId,
        );
        // Maintain a dedicated title FTS row per thread so title-only matches always hit.
        const titleItemId = `title:${t.threadId}`;
        replaceFtsRow(
          t.title,
          `${t.title} ${t.branch ?? ""}`.trim(),
          t.projectTitle,
          t.repository ? (normalizeRepoIdentifier(t.repository) ?? "") : "",
          input.label,
          input.environmentId,
          t.threadId,
          titleItemId,
          "title",
        );
      }

      const upsertItemStmt = this.#db.prepare(`
        INSERT INTO fleet_items (
          environment_id, item_id, thread_id, source, text, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(environment_id, item_id) DO UPDATE SET
          source = excluded.source,
          text = excluded.text,
          updated_at = excluded.updated_at
      `);

      const lookupThreadStmt = this.#db.prepare(
        "SELECT title, project_title, repository FROM fleet_threads WHERE environment_id = ? AND thread_id = ?",
      );

      for (const item of input.items) {
        upsertItemStmt.run(
          input.environmentId,
          item.itemId,
          item.threadId,
          item.source,
          item.text,
          item.createdAt,
          item.updatedAt,
        );
        let meta = threadMeta.get(item.threadId);
        if (!meta) {
          const row = lookupThreadStmt.get(input.environmentId, item.threadId) as
            | { title?: string; project_title?: string; repository?: string | null }
            | undefined;
          meta = {
            title: row?.title ?? "",
            projectTitle: row?.project_title ?? "",
            repository: row?.repository ?? "",
          };
          threadMeta.set(item.threadId, meta);
        }
        replaceFtsRow(
          meta.title,
          item.text,
          meta.projectTitle,
          meta.repository,
          input.label,
          input.environmentId,
          item.threadId,
          item.itemId,
          item.source,
        );
      }

      const upsertRepoStmt = this.#db.prepare(`
        INSERT INTO fleet_repos (
          repository, remote_url, title, default_branch, dir, path, skip, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository) DO UPDATE SET
          remote_url = COALESCE(excluded.remote_url, fleet_repos.remote_url),
          title = COALESCE(NULLIF(excluded.title, ''), fleet_repos.title),
          default_branch = COALESCE(excluded.default_branch, fleet_repos.default_branch),
          dir = COALESCE(excluded.dir, fleet_repos.dir),
          path = COALESCE(excluded.path, fleet_repos.path),
          skip = CASE WHEN excluded.skip = 1 THEN 1 ELSE fleet_repos.skip END,
          updated_at = excluded.updated_at
      `);

      const upsertPresenceStmt = this.#db.prepare(`
        INSERT INTO fleet_repo_presence (
          repository, environment_id, project_id, workspace_root, updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(environment_id, project_id) DO UPDATE SET
          repository = excluded.repository,
          workspace_root = excluded.workspace_root,
          updated_at = excluded.updated_at
      `);

      const reconcileProjectRepoStmt = this.#db.prepare(
        "UPDATE fleet_threads SET repository = ? WHERE environment_id = ? AND project_id = ? AND repository IS NOT ?",
      );
      const reconcileProjectFtsStmt = this.#db.prepare(
        `UPDATE fleet_items_fts SET repository = ?1
         WHERE rowid IN (
           SELECT m.fts_rowid FROM fleet_threads t
           JOIN fleet_fts_map m
             ON m.environment_id = t.environment_id AND m.item_id = 'title:' || t.thread_id
           WHERE t.environment_id = ?2 AND t.project_id = ?3
           UNION ALL
           SELECT m.fts_rowid FROM fleet_threads t
           JOIN fleet_items i
             ON i.environment_id = t.environment_id AND i.thread_id = t.thread_id
           JOIN fleet_fts_map m
             ON m.environment_id = i.environment_id AND m.item_id = i.item_id
           WHERE t.environment_id = ?2 AND t.project_id = ?3
         ) AND repository IS NOT ?1`,
      );

      const previousRepos = this.#db
        .prepare("SELECT repository FROM fleet_repo_presence WHERE environment_id = ?")
        .all(input.environmentId) as Array<{ repository: string }>;
      this.#db
        .prepare("DELETE FROM fleet_repo_presence WHERE environment_id = ?")
        .run(input.environmentId);
      for (const r of input.repos) {
        const normalized = normalizeRepoIdentifier(r.repository);
        if (!normalized) continue;
        upsertRepoStmt.run(
          normalized,
          r.remoteUrl ?? defaultRemoteUrlForRepo(normalized),
          r.title || normalized.split("/").at(-1) || normalized,
          r.defaultBranch,
          r.dir,
          r.path,
          r.skip ? 1 : 0,
          input.syncedAt,
        );
        if (r.projectId && r.workspaceRoot) {
          upsertPresenceStmt.run(
            normalized,
            input.environmentId,
            r.projectId,
            r.workspaceRoot,
            input.syncedAt,
          );
          const updatedThreads = reconcileProjectRepoStmt.run(
            normalized,
            input.environmentId,
            r.projectId,
            normalized,
          );
          if (updatedThreads.changes > 0) {
            reconcileProjectFtsStmt.run(normalized, input.environmentId, r.projectId);
          }
        }
      }

      this.#db
        .prepare(`DELETE FROM fleet_repos WHERE repository IN (${previousRepos.map(() => "?").join(",") || "NULL"})
        AND manual = 0 AND dir IS NULL AND path IS NULL AND skip = 0
        AND repository NOT IN (SELECT repository FROM fleet_repo_presence)`)
        .run(...previousRepos.map((repo) => repo.repository));
      this.#db.exec("COMMIT");
      return {
        threadsUpserted: input.threads.length,
        itemsUpserted: input.items.length,
      };
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Saves a catalog entry. `manual` (the default) marks it saved by a person, so it outlives every
   * Mac that has it cloned; discovery passes false and never clears an earlier manual save.
   */
  upsertCatalogRepo(input: FleetUpsertRepoInput, nowIso: string, manual = true): void {
    const normalized = normalizeRepoIdentifier(input.repository);
    if (!normalized) {
      throw new Error(`Invalid repository identifier: "${input.repository}"`);
    }
    const repoName = normalized.split("/").at(-1) ?? normalized;
    this.#db
      .prepare(
        `INSERT INTO fleet_repos (
           repository, remote_url, title, default_branch, dir, path, skip, updated_at, manual
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repository) DO UPDATE SET
           remote_url = COALESCE(excluded.remote_url, fleet_repos.remote_url),
           title = COALESCE(NULLIF(excluded.title, ''), fleet_repos.title),
           default_branch = COALESCE(excluded.default_branch, fleet_repos.default_branch),
           dir = COALESCE(excluded.dir, fleet_repos.dir),
           path = COALESCE(excluded.path, fleet_repos.path),
           skip = excluded.skip,
           updated_at = excluded.updated_at,
           manual = MAX(fleet_repos.manual, excluded.manual)`,
      )
      .run(
        normalized,
        input.remoteUrl !== undefined ? input.remoteUrl : defaultRemoteUrlForRepo(normalized),
        input.title ?? repoName,
        input.defaultBranch ?? null,
        input.dir ?? null,
        input.path ?? null,
        input.skip ? 1 : 0,
        nowIso,
        manual ? 1 : 0,
      );
  }

  recordRepoPresence(input: {
    readonly repository: string;
    readonly environmentId: string;
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly title: string;
    readonly remoteUrl?: string | null;
    readonly nowIso: string;
  }): void {
    const normalized = normalizeRepoIdentifier(input.repository);
    if (!normalized) return;
    this.upsertCatalogRepo(
      {
        repository: normalized,
        remoteUrl: input.remoteUrl ?? defaultRemoteUrlForRepo(normalized),
        title: input.title,
      },
      input.nowIso,
      false,
    );
    this.#db
      .prepare(
        `INSERT INTO fleet_repo_presence (
           repository, environment_id, project_id, workspace_root, updated_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(environment_id, project_id) DO UPDATE SET
           repository = excluded.repository,
           workspace_root = excluded.workspace_root,
           updated_at = excluded.updated_at`,
      )
      .run(normalized, input.environmentId, input.projectId, input.workspaceRoot, input.nowIso);
  }

  listMachines(): NonNullable<FleetListReposResult["machines"]> {
    const rows = this.#db
      .prepare(`SELECT environment_id, label, reachable, last_synced_at
      FROM fleet_peers ORDER BY is_local DESC, label ASC`)
      .all() as Array<{
      environment_id: string;
      label: string;
      reachable: number;
      last_synced_at: string | null;
    }>;
    return rows.map((row) => ({
      environmentId: EnvironmentId.make(row.environment_id),
      label: row.label,
      reachable: row.reachable === 1,
      lastSyncedAt: row.last_synced_at,
    }));
  }

  listRepos(): ReadonlyArray<FleetRepoEntry> {
    const repoRows = this.#db
      .prepare(
        `SELECT repository, remote_url, title, default_branch, dir, path, skip
         FROM fleet_repos
         ORDER BY repository ASC`,
      )
      .all() as Array<{
      repository: string;
      remote_url: string | null;
      title: string;
      default_branch: string | null;
      dir: string | null;
      path: string | null;
      skip: number;
    }>;

    const presenceRows = this.#db
      .prepare(
        `SELECT rp.repository, rp.environment_id, rp.project_id, rp.workspace_root,
                COALESCE(p.label, rp.environment_id) AS machine_label,
                COALESCE(p.reachable, 0) AS reachable
         FROM fleet_repo_presence rp
         LEFT JOIN fleet_peers p ON p.environment_id = rp.environment_id`,
      )
      .all() as Array<{
      repository: string;
      environment_id: string;
      project_id: string;
      workspace_root: string;
      machine_label: string;
      reachable: number;
    }>;

    const byRepo = new Map<string, FleetRepoEntry["presentOn"][number][]>();
    for (const row of presenceRows) {
      const list = byRepo.get(row.repository) ?? [];
      list.push({
        environmentId: EnvironmentId.make(row.environment_id),
        machineLabel: row.machine_label,
        projectId: ProjectId.make(row.project_id),
        workspaceRoot: row.workspace_root,
        reachable: row.reachable === 1,
      });
      byRepo.set(row.repository, list);
    }

    return repoRows.map((row) => ({
      repository: row.repository,
      remoteUrl: row.remote_url,
      title: row.title,
      defaultBranch: row.default_branch,
      dir: row.dir,
      path: row.path,
      skip: row.skip === 1,
      presentOn: byRepo.get(row.repository) ?? [],
    }));
  }

  exportLocalFeed(
    input: FleetFeedQuery & {
      readonly localEnvironmentId: string;
      readonly localLabel: string;
      readonly limit: number;
      readonly generatedAt: string;
    },
  ): FleetFeedPayload {
    const clampedLimit = Math.max(1, Math.min(input.limit, 2000));
    const threadSince =
      input.threadCursor === undefined
        ? (input.since ?? "")
        : (input.threadCursor?.updatedAt ?? "");
    const itemSince =
      input.itemCursor === undefined ? (input.since ?? "") : (input.itemCursor?.updatedAt ?? "");

    const allThreadRows = (
      input.threadCursor
        ? this.#db
            .prepare(
              `SELECT thread_id, project_id, project_title, repository, title, branch,
                      archived, settled, created_at, updated_at, workstream_lead
               FROM fleet_threads
               WHERE environment_id = ? AND (updated_at, thread_id) > (?, ?)
               ORDER BY updated_at ASC, thread_id ASC
               LIMIT ?`,
            )
            .all(
              input.localEnvironmentId,
              input.threadCursor.updatedAt,
              input.threadCursor.id,
              clampedLimit + 1,
            )
        : this.#db
            .prepare(
              `SELECT thread_id, project_id, project_title, repository, title, branch,
                      archived, settled, created_at, updated_at, workstream_lead
               FROM fleet_threads
               WHERE environment_id = ? AND updated_at > ?
               ORDER BY updated_at ASC, thread_id ASC
               LIMIT ?`,
            )
            .all(input.localEnvironmentId, threadSince, clampedLimit + 1)
    ) as Array<{
      thread_id: string;
      project_id: string;
      project_title: string;
      repository: string | null;
      title: string;
      branch: string | null;
      workstream_lead: number;
      archived: number;
      settled: number;
      created_at: string;
      updated_at: string;
    }>;

    const threadRows = allThreadRows.slice(0, clampedLimit);
    const allItemRows = (
      input.itemCursor
        ? this.#db
            .prepare(
              `SELECT item_id, thread_id, source, text, created_at, updated_at
               FROM fleet_items
               WHERE environment_id = ? AND (updated_at, item_id) > (?, ?)
               ORDER BY updated_at ASC, item_id ASC
               LIMIT ?`,
            )
            .all(
              input.localEnvironmentId,
              input.itemCursor.updatedAt,
              input.itemCursor.id,
              clampedLimit * 4 + 1,
            )
        : this.#db
            .prepare(
              `SELECT item_id, thread_id, source, text, created_at, updated_at
               FROM fleet_items
               WHERE environment_id = ? AND updated_at > ?
               ORDER BY updated_at ASC, item_id ASC
               LIMIT ?`,
            )
            .all(input.localEnvironmentId, itemSince, clampedLimit * 4 + 1)
    ) as Array<{
      item_id: string;
      thread_id: string;
      source: FleetSearchSource;
      text: string;
      created_at: string;
      updated_at: string;
    }>;

    const itemRows = allItemRows.slice(0, clampedLimit * 4);
    const repoRows = this.#db
      .prepare(
        `SELECT r.repository, r.remote_url, r.title, r.default_branch, r.dir, r.path, r.skip,
                rp.project_id, rp.workspace_root
         FROM fleet_repos r
         LEFT JOIN fleet_repo_presence rp
           ON rp.repository = r.repository AND rp.environment_id = ?
         ORDER BY r.repository ASC`,
      )
      .all(input.localEnvironmentId) as Array<{
      repository: string;
      remote_url: string | null;
      title: string;
      default_branch: string | null;
      dir: string | null;
      path: string | null;
      skip: number;
      project_id: string | null;
      workspace_root: string | null;
    }>;

    const threadsHasMore = allThreadRows.length > clampedLimit;
    const itemsHasMore = allItemRows.length > clampedLimit * 4;
    const threadEnd = threadRows.at(-1);
    const itemEnd = itemRows.at(-1);
    const nextCursor = legacyFeedCursor(
      input.since,
      threadRows.map((t) => t.updated_at),
      itemRows.map((i) => i.updated_at),
      clampedLimit,
    );

    return {
      environmentId: EnvironmentId.make(input.localEnvironmentId),
      label: input.localLabel,
      generatedAt: input.generatedAt,
      nextCursor,
      threadCursor: threadEnd
        ? { updatedAt: threadEnd.updated_at, id: threadEnd.thread_id }
        : (input.threadCursor ?? null),
      itemCursor: itemEnd
        ? { updatedAt: itemEnd.updated_at, id: itemEnd.item_id }
        : (input.itemCursor ?? null),
      threadsHasMore,
      itemsHasMore,
      threads: threadRows.map((t) => ({
        threadId: ThreadId.make(t.thread_id),
        projectId: ProjectId.make(t.project_id),
        projectTitle: t.project_title,
        repository: t.repository,
        title: t.title,
        branch: t.branch,
        ...(t.workstream_lead === 1 ? { workstreamLead: true } : {}),
        archived: t.archived === 1,
        settled: t.settled === 1,
        createdAt: t.created_at,
        updatedAt: t.updated_at,
      })),
      items: itemRows.map((i) => ({
        itemId: i.item_id,
        threadId: ThreadId.make(i.thread_id),
        source: i.source,
        text: i.text,
        createdAt: i.created_at,
        updatedAt: i.updated_at,
      })),
      repos: repoRows.map((r) => ({
        repository: r.repository,
        remoteUrl: r.remote_url,
        title: r.title,
        defaultBranch: r.default_branch,
        dir: r.dir,
        path: r.path,
        skip: r.skip === 1,
        projectId: r.project_id ? ProjectId.make(r.project_id) : null,
        workspaceRoot: r.workspace_root,
      })),
    };
  }

  search(input: FleetSearchInput, localEnvironmentId: string): ReadonlyArray<FleetSearchMatch> {
    const ftsQuery = buildSafeFtsQuery(input.query);
    if (!ftsQuery) return [];
    const limit = Math.max(1, Math.min(input.limit ?? 30, 100));
    const includeArchived = input.includeArchived ?? true;
    const includeLocal = input.includeLocal ?? true;

    const rawLimit = limit * 6;
    const rows = this.#db
      .prepare(
        `SELECT
           fts.environment_id,
           fts.thread_id,
           fts.item_id,
           fts.source,
           fts.text AS matched_text,
           bm25(fleet_items_fts, 4.0, 1.0, 2.0, 2.0, 1.5) AS rank_score,
           t.project_id,
           t.project_title,
           t.repository,
           t.title,
           t.branch,
           t.workstream_lead,
           t.archived,
           t.settled,
           t.updated_at,
           i.created_at AS message_created_at,
           COALESCE(p.label, fts.machine_label) AS machine_label,
           COALESCE(p.reachable, 0) AS reachable,
           p.last_synced_at
         FROM fleet_items_fts AS fts
         JOIN fleet_threads AS t
           ON t.environment_id = fts.environment_id AND t.thread_id = fts.thread_id
         LEFT JOIN fleet_items AS i
           ON i.environment_id = fts.environment_id AND i.item_id = fts.item_id
         LEFT JOIN fleet_peers AS p
           ON p.environment_id = fts.environment_id
         WHERE fleet_items_fts MATCH ?
           AND (? IS NULL OR fts.environment_id = ?)
           AND (? = 1 OR t.archived = 0)
           AND (? = 1 OR fts.environment_id != ?)
         ORDER BY rank_score ASC, t.updated_at DESC
         LIMIT ?`,
      )
      .all(
        ftsQuery,
        input.environmentId ?? null,
        input.environmentId ?? null,
        includeArchived ? 1 : 0,
        includeLocal ? 1 : 0,
        localEnvironmentId,
        rawLimit,
      ) as Array<{
      environment_id: string;
      thread_id: string;
      item_id: string;
      source: FleetSearchSource;
      matched_text: string;
      project_id: string;
      project_title: string;
      repository: string | null;
      title: string;
      branch: string | null;
      workstream_lead: number;
      archived: number;
      settled: number;
      updated_at: string;
      message_created_at: string | null;
      machine_label: string;
      reachable: number;
      last_synced_at: string | null;
    }>;

    // Deduplicate to best hit per (environment_id, thread_id).
    const seen = new Set<string>();
    const matches: FleetSearchMatch[] = [];
    for (const row of rows) {
      const key = `${row.environment_id}:${row.thread_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({
        environmentId: EnvironmentId.make(row.environment_id),
        machineLabel: row.machine_label,
        threadId: ThreadId.make(row.thread_id),
        projectId: ProjectId.make(row.project_id),
        projectTitle: row.project_title,
        repository: row.repository,
        title: row.title,
        branch: row.branch,
        source: row.source,
        snippet: makeSnippet(row.matched_text || row.title, input.query),
        ...(row.workstream_lead === 1 ? { workstreamLead: true } : {}),
        archived: row.archived === 1,
        settled: row.settled === 1,
        reachable: row.reachable === 1,
        lastSyncedAt: row.last_synced_at,
        updatedAt: row.updated_at,
        messageCreatedAt: row.message_created_at,
      });
      if (matches.length >= limit) break;
    }

    return matches;
  }

  #mirroredUsage(): Array<{ environment_id: string; bytes: number }> {
    // Logical row bytes include the FTS copy and mapping. Shared pages, free space and WAL
    // cannot be attributed to a peer and must never make local history evict mirrored data.
    return this.#db
      .prepare(`
      SELECT environment_id, SUM(bytes) AS bytes FROM (
        SELECT t.environment_id, ${THREAD_BYTES} AS bytes
        FROM fleet_threads t JOIN fleet_peers p ON p.environment_id = t.environment_id WHERE p.is_local = 0
        UNION ALL
        SELECT i.environment_id, ${ITEM_BYTES} AS bytes
        FROM fleet_items i JOIN fleet_peers p ON p.environment_id = i.environment_id WHERE p.is_local = 0
        UNION ALL
        SELECT f.environment_id, ${FTS_BYTES} AS bytes
        FROM fleet_peers p JOIN fleet_fts_map m ON m.environment_id = p.environment_id
        CROSS JOIN fleet_items_fts f ON f.rowid = m.fts_rowid WHERE p.is_local = 0
      ) GROUP BY environment_id
    `)
      .all() as Array<{ environment_id: string; bytes: number }>;
  }

  getMirroredBytes(): number {
    return this.#mirroredUsage().reduce((sum, peer) => sum + peer.bytes, 0);
  }

  enforceDiskBudget(maxMirrorBytes: number): number {
    // On disk, total DB bytes upper-bound logical mirrored bytes; skip the full scan when under cap.
    if (this.dbPath !== ":memory:" && this.getDbBytes() <= maxMirrorBytes) return 0;
    const usage = this.#mirroredUsage();
    let total = usage.reduce((sum, peer) => sum + peer.bytes, 0);
    if (total <= maxMirrorBytes) return 0;
    const candidates = this.#db.prepare(`
      SELECT i.item_id, i.updated_at, 0 AS is_thread, ${ITEM_BYTES} + COALESCE((
        SELECT ${FTS_BYTES} FROM fleet_fts_map m JOIN fleet_items_fts f ON f.rowid = m.fts_rowid
        WHERE m.environment_id = i.environment_id AND m.item_id = i.item_id
      ), 0) AS bytes FROM fleet_items i
      WHERE i.environment_id = ?
      UNION ALL
      SELECT t.thread_id, t.updated_at, 1 AS is_thread, ${THREAD_BYTES} + COALESCE((
        SELECT ${FTS_BYTES} FROM fleet_fts_map m JOIN fleet_items_fts f ON f.rowid = m.fts_rowid
        WHERE m.environment_id = t.environment_id AND m.item_id = 'title:' || t.thread_id
      ), 0) AS bytes FROM fleet_threads t
      WHERE t.environment_id = ? AND NOT EXISTS (
        SELECT 1 FROM fleet_items i WHERE i.environment_id = t.environment_id AND i.thread_id = t.thread_id
      )
      ORDER BY updated_at ASC, item_id ASC LIMIT 500
    `);
    const delFts = this.#db.prepare(`DELETE FROM fleet_items_fts WHERE rowid IN (
      SELECT fts_rowid FROM fleet_fts_map WHERE environment_id = ? AND item_id = ?)`);
    const delMap = this.#db.prepare(
      "DELETE FROM fleet_fts_map WHERE environment_id = ? AND item_id = ?",
    );
    const delItem = this.#db.prepare(
      "DELETE FROM fleet_items WHERE environment_id = ? AND item_id = ?",
    );
    const delThread = this.#db.prepare(
      "DELETE FROM fleet_threads WHERE environment_id = ? AND thread_id = ?",
    );
    const pending = new Map<string, Array<{ item_id: string; is_thread: number; bytes: number }>>();
    let deleted = 0;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      while (total > maxMirrorBytes) {
        const largest = usage.toSorted(
          (a, b) => b.bytes - a.bytes || a.environment_id.localeCompare(b.environment_id),
        )[0];
        if (!largest || largest.bytes === 0) break;
        let rows = pending.get(largest.environment_id);
        if (!rows?.length) {
          rows = candidates.all(largest.environment_id, largest.environment_id) as Array<{
            item_id: string;
            is_thread: number;
            bytes: number;
          }>;
          pending.set(largest.environment_id, rows);
        }
        const row = rows.shift();
        if (!row) break;
        const key = row.is_thread === 1 ? `title:${row.item_id}` : row.item_id;
        delFts.run(largest.environment_id, key);
        delMap.run(largest.environment_id, key);
        (row.is_thread === 1 ? delThread : delItem).run(largest.environment_id, row.item_id);
        deleted++;
        total -= row.bytes;
        largest.bytes -= row.bytes;
      }
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
    return deleted;
  }

  getDbBytes(): number {
    if (this.dbPath === ":memory:") return 0;
    try {
      let total = NodeFS.statSync(this.dbPath).size;
      for (const suffix of ["-wal", "-shm"]) {
        try {
          total += NodeFS.statSync(`${this.dbPath}${suffix}`).size;
        } catch {
          // ignore absent sidecar
        }
      }
      return total;
    } catch {
      return 0;
    }
  }

  getStatus(localEnvironmentId: EnvironmentId, localLabel: string): FleetStatusResult {
    const peerRows = this.#db
      .prepare(
        `SELECT p.environment_id, p.label, p.reachable, p.is_local, p.last_synced_at, p.last_error,
                (SELECT COUNT(*) FROM fleet_threads t WHERE t.environment_id = p.environment_id) AS thread_count,
                (SELECT COUNT(*) FROM fleet_items i WHERE i.environment_id = p.environment_id) AS item_count,
                (SELECT MIN(created_at) FROM fleet_items i WHERE i.environment_id = p.environment_id) AS oldest_item_at
         FROM fleet_peers p
         ORDER BY p.is_local DESC, p.label ASC`,
      )
      .all() as Array<{
      environment_id: string;
      label: string;
      reachable: number;
      is_local: number;
      last_synced_at: string | null;
      last_error: string | null;
      thread_count: number;
      item_count: number;
      oldest_item_at: string | null;
    }>;

    const repoCountRow = this.#db.prepare("SELECT COUNT(*) AS cnt FROM fleet_repos").get() as {
      cnt: number;
    };

    const peers: FleetPeerStatus[] = peerRows.map((p) => ({
      environmentId: EnvironmentId.make(p.environment_id),
      label: p.label,
      reachable: p.reachable === 1,
      isLocal: p.is_local === 1,
      lastSyncedAt: p.last_synced_at,
      lastError: p.last_error,
      threadCount: p.thread_count,
      itemCount: p.item_count,
      oldestItemAt: p.oldest_item_at,
    }));

    return {
      localEnvironmentId,
      localLabel,
      config: this.getConfig(),
      dbBytes: this.getDbBytes(),
      mirroredBytes: this.getMirroredBytes(),
      totalThreads: peers.reduce((sum, p) => sum + p.threadCount, 0),
      totalItems: peers.reduce((sum, p) => sum + p.itemCount, 0),
      totalRepos: repoCountRow?.cnt ?? 0,
      peers,
    };
  }
}
