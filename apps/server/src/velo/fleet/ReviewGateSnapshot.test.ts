// oxlint-disable effecttsgo/node-builtin-import -- The fixture creates a native SQLite database in a temporary directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { REVIEW_GATE_SNAPSHOT_MAX_AGE_MS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { readReviewGateSnapshot, reviewGateForPullRequest } from "./ReviewGateSnapshot.ts";

const at = "2026-03-01T03:55:00.000Z";
const now = Date.parse(at) + 5 * 60_000;
const entry = {
  repo: "Acme/app",
  number: 12,
  head: "A".repeat(40),
  stage: "review",
  notes: ["needs a gate run"],
};
const digest = { v: 2, source: "digest", at, entries: [entry] };

function seed(stateDirectory: string, value: string) {
  const directory = NodePath.join(stateDirectory, "fleet");
  NodeFS.mkdirSync(directory, { recursive: true });
  using database = new NodeSqlite.DatabaseSync(NodePath.join(directory, "fleet.db"));
  database.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  database.prepare("INSERT INTO meta (key, value) VALUES ('digest:snapshot', ?)").run(value);
}

function readSnapshot(value: string, time = now, repository = entry.repo) {
  using home = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mtalk-review-gate-"));
  seed(NodePath.join(home.path, ".local", "state"), value);
  return readReviewGateSnapshot({ homeDirectory: home.path, now: time, repository });
}

describe("review gate snapshot", () => {
  it("requires the exact gate note, separates human review from waiting and approved, and matches full heads", () => {
    const snapshot = readSnapshot(
      JSON.stringify({
        ...digest,
        entries: [
          entry,
          { ...entry, number: 13, notes: ["gate: human review required"] },
          { ...entry, number: 14, notes: ["needs a gate run later"] },
          { ...entry, number: 15, stage: "fixable", notes: ["conflicts"] },
          { ...entry, number: 16, stage: "gate_reviewing", notes: [] },
          { ...entry, number: 17, stage: "ready", notes: ["approved by a reviewer"] },
          { ...entry, number: 18, stage: "approved_blocked", notes: [] },
          { ...entry, number: 19, head: "b".repeat(64) },
          { ...entry, repo: "Acme/other" },
        ],
      }),
    );
    const gate = (number: number, headSha = "a".repeat(40)) =>
      reviewGateForPullRequest(snapshot, { repository: entry.repo, number, headSha });
    expect(snapshot.size).toBe(8);
    expect(gate(12)).toEqual({ state: "ready", snapshotAt: at });
    expect(gate(13)?.state).toBe("blocked");
    expect(gate(14)?.state).toBe("blocked");
    expect(gate(15)?.state).toBe("blocked");
    expect(gate(16)?.state).toBe("waiting");
    expect(gate(17)?.state).toBe("approved");
    expect(gate(18)?.state).toBe("approved");
    expect(gate(19, "b".repeat(64))?.state).toBe("ready");
    expect(gate(12, "a".repeat(7))).toBeUndefined();
    expect(gate(12, "a".repeat(39) + "b")).toBeUndefined();
  });

  it("rejects malformed rows without losing valid decisions", () => {
    const snapshot = readSnapshot(
      JSON.stringify({
        ...digest,
        entries: [
          entry,
          null,
          { ...entry, number: 0 },
          { ...entry, number: 1.5 },
          { ...entry, number: 13, head: "a".repeat(7) },
          { ...entry, number: 14, head: "a".repeat(41) },
          { ...entry, number: 15, head: "g".repeat(40) },
          { ...entry, number: 16, notes: ["needs a gate run", null] },
          { ...entry, number: 17, stage: "ready", notes: "malformed" },
          { ...entry, number: 18, stage: null },
        ],
      }),
    );
    expect([...snapshot.keys()]).toEqual(["acme/app#12"]);
  });

  it("accepts the freshness boundary and rejects stale or future decisions", () => {
    const value = JSON.stringify(digest);
    const expiresAt = Date.parse(at) + REVIEW_GATE_SNAPSHOT_MAX_AGE_MS;
    expect(readSnapshot(value, expiresAt).size).toBe(1);
    expect(readSnapshot(value, expiresAt + 1).size).toBe(0);
    expect(readSnapshot(value, Date.parse(at) - 1).size).toBe(0);
    expect(readSnapshot(value, Number.NaN).size).toBe(0);
  });

  it.each([
    { at: "not-a-date" },
    { at: "2026-02-29T03:55:00.000Z" },
    { at: "Sun, 01 Mar 2026 03:55:00 GMT" },
    { v: 1 },
    { v: 3 },
    { source: "other" },
    { entries: entry },
  ])("fails closed for an invalid digest %j", (invalid) => {
    expect(readSnapshot(JSON.stringify({ ...digest, ...invalid })).size).toBe(0);
  });

  it("ignores malformed JSON", () => {
    expect(readSnapshot(JSON.stringify(digest).slice(0, -1)).size).toBe(0);
  });

  it("honors XDG_STATE_HOME without creating or falling back to a missing database", () => {
    using home = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mtalk-review-gate-"));
    const input = { homeDirectory: home.path, now, repository: entry.repo };
    const state = NodePath.join(home.path, "custom");
    const xdg = { ...input, environment: { XDG_STATE_HOME: state } };
    const defaultState = NodePath.join(home.path, ".local", "state");
    const fleet = NodePath.join(defaultState, "fleet");
    NodeFS.mkdirSync(fleet, { recursive: true });
    expect(readReviewGateSnapshot(input).size).toBe(0);
    expect(NodeFS.readdirSync(fleet)).toEqual([]);
    seed(defaultState, JSON.stringify(digest));
    expect(readReviewGateSnapshot(xdg).size).toBe(0);
    seed(state, JSON.stringify({ ...digest, entries: [{ ...entry, number: 42 }] }));
    expect([...readReviewGateSnapshot(xdg).keys()]).toEqual(["acme/app#42"]);
  });
});
