import { EnvironmentId, UsageLimitSourceId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { syncCodexAccounts } from "./codexAccountsFile.ts";
const repo = { accessToken: "fake-token", owner: "example", repo: "private-config" };
const target = (environmentId: string, sourceId: string) => ({
  environmentId: EnvironmentId.make(environmentId),
  sourceId: UsageLimitSourceId.make(sourceId),
});
const file = (record: unknown, sha = "first") =>
  new Response(
    JSON.stringify({
      type: "file",
      sha,
      encoding: "base64",
      content: Buffer.from(JSON.stringify(record)).toString("base64"),
    }),
  );

describe("codex fleet account file", () => {
  const change = {
    identity: { email: "New@Example.com" },
    previous: null,
    targets: [target("mac-a", "proxy-a")],
    savedAt: "2026-12-11T00:00:00.000Z",
  };
  const existing = { email: "new@example.com", targets: change.targets };
  it.each([
    { accounts: "wrong" },
    { accounts: [existing, existing] },
    { accounts: [{ ...existing, token: "refuse" }] },
    { accounts: [{ ...existing, targets: [target("mac-a", "https://unsafe/path")] }] },
    { accounts: [{ ...existing, targets: [...change.targets, ...change.targets] }] },
    { version: 2 },
  ])("never overwrites malformed shared state", async (patch) => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValue(file({ version: 1, savedAt: change.savedAt, accounts: [], ...patch }));
    await expect(syncCodexAccounts(repo, network, change)).rejects.toThrow();
    expect(network).toHaveBeenCalledTimes(1);
  });
  it("rejects stale edits and unverified insertions through update", async () => {
    for (const previous of [null, { ...existing, targets: [target("other", "hub")] }]) {
      const network = vi
        .fn<typeof fetch>()
        .mockResolvedValue(file({ version: 1, savedAt: change.savedAt, accounts: [existing] }));
      await expect(syncCodexAccounts(repo, network, { ...change, previous })).rejects.toThrow(
        /changed/,
      );
      expect(network).toHaveBeenCalledTimes(1);
    }
    const network = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 404 }));
    await expect(
      syncCodexAccounts(repo, network, { ...change, previous: existing }),
    ).rejects.toThrow(/changed/);
    expect(network).toHaveBeenCalledTimes(1);
  });
  it("rejects partial identity duplicates on every attempt while preserving distinct workspaces", async () => {
    const work = { ...existing, workspaceId: "work" };
    const current = { version: 1, savedAt: change.savedAt, accounts: [work] };
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(new Response("conflict", { status: 409 }))
      .mockResolvedValueOnce(file(current, "second"));
    await expect(syncCodexAccounts(repo, network, change)).rejects.toThrow(/changed/);
    expect(network).toHaveBeenCalledTimes(3);

    const personal = { ...change.identity, workspaceId: "personal" };
    const enroll = { ...change, identity: personal };
    const partial = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(file({ ...current, accounts: [existing] }));
    await expect(syncCodexAccounts(repo, partial, enroll)).rejects.toThrow(/changed/);
    expect(partial).toHaveBeenCalledTimes(1);

    const distinct = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(file(current))
      .mockResolvedValueOnce(new Response(JSON.stringify({ content: { sha: "second" } })));
    expect(await syncCodexAccounts(repo, distinct, enroll)).toEqual([
      work,
      { ...existing, workspaceId: "personal" },
    ]);
  });
  it("removes the selected row of a legacy overlapping pair without changing the other", async () => {
    const work = { ...existing, workspaceId: "work" };
    const legacy = { version: 1, savedAt: change.savedAt, accounts: [work, existing] };
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(file(legacy))
      .mockResolvedValueOnce(new Response(JSON.stringify({ content: { sha: "second" } })));
    const removed = await syncCodexAccounts(repo, network, {
      ...change,
      previous: existing,
      targets: [],
    });
    expect(removed).toEqual([work]);
  });
  it("re-reads after a conflict and preserves the other account", async () => {
    const current = {
      version: 1 as const,
      savedAt: "2026-12-11T00:00:00.000Z",
      accounts: [{ email: "other@example.com", targets: [target("mac-b", "proxy-b")] }],
    };
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(new Response("conflict", { status: 409 }))
      .mockResolvedValueOnce(file(current, "second"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ content: { sha: "third" } })));
    const saved = await syncCodexAccounts(repo, network, change);
    const last = JSON.parse(String(network.mock.calls.at(-1)?.[1]?.body));
    expect(last.sha).toBe("second");
    expect(JSON.parse(Buffer.from(last.content, "base64").toString("utf8")).accounts).toEqual([
      current.accounts[0],
      existing,
    ]);
    expect(saved.map((account) => account.email)).toEqual(["other@example.com", "new@example.com"]);
    expect(network).toHaveBeenCalledTimes(4);
  });
});
