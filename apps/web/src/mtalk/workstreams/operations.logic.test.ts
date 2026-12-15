import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { readWorkstreamTag } from "@t3tools/client-runtime/mtalk/workstreams";
import { createMemoryStorage } from "../../lib/storage";
import { dictionary } from "./dictionary";
import { moveWorkstreamThreads, renameWorkstreamThreads, renameMerge } from "./operations.logic";
it("writes owner tags before forgetting and keeps a successful move when forgetting fails, including letting rules place it", async () => {
  for (const name of ["  Moved  ", undefined]) {
    const thread = {
      environmentId: EnvironmentId.make("machine"),
      threadId: ThreadId.make("t"),
      tags: ["ws:Old", "ws~:Auto"],
    };
    const tags = new Set(thread.tags);
    let forgotten = false;
    const failed = await moveWorkstreamThreads([thread], name, false, {
      enabled: () => true,
      tags: () => [...tags],
      tag: async (_, change) => {
        if (change.enabled) tags.add(change.tag);
        else tags.delete(change.tag);
        return { _tag: "Success" };
      },
      forget: async () => {
        forgotten = true;
        expect(readWorkstreamTag([...tags])).toBe(name?.trim());
        throw new Error("organizer unavailable");
      },
    });
    expect(forgotten).toBe(true);
    expect(failed).toEqual([]);
    expect(readWorkstreamTag([...tags])).toBe(name?.trim());
    expect([...tags].some((t) => t.startsWith("ws~:"))).toBe(false);
  }
});

it("forgets every thread the owner action succeeded on, including ones needing no tag change", async () => {
  for (const name of ["New", undefined]) {
    const threads = ["ok", "failed"].map((id) => ({
      environmentId: EnvironmentId.make("a"),
      threadId: ThreadId.make(id),
      tags: ["ws:Old"] as readonly string[],
    }));
    const forgotten: string[] = [];
    const options = {
      enabled: () => true,
      tags: (t: (typeof threads)[number]) => t.tags,
      tag: async (t: (typeof threads)[number]) => ({
        _tag: t.threadId === "ok" ? "Success" : "Failure",
      }),
      forget: async (done: readonly (typeof threads)[number][]) => {
        forgotten.push(...done.map((t) => t.threadId));
      },
    };
    expect(
      (await moveWorkstreamThreads(threads, name, false, options)).map((t) => t.threadId),
    ).toEqual(["failed"]);
    expect(forgotten).toEqual(["ok"]);
    forgotten.length = 0;
    await moveWorkstreamThreads([threads[1]!], name, false, options);
    expect(forgotten).toEqual([]);
    await moveWorkstreamThreads(
      [{ ...threads[0]!, tags: name ? ["ws:" + name] : [] }],
      name,
      false,
      options,
    );
    expect(forgotten).toEqual(["ok"]);
  }
});
it("reports rename record failure on every machine, writes tags first, and preserves an organizer error and merge on Retry", async () => {
  const organizer = EnvironmentId.make("organizer"),
    other = EnvironmentId.make("other");
  for (const failing of [other, organizer]) {
    const events: string[] = [];
    const input = { from: "Old", to: "New", merge: true };
    const options = {
      organizer,
      machines: [other, organizer],
      move: async () => {
        events.push("tags");
        return [];
      },
      rename: async (id: EnvironmentId, request: typeof input) => {
        events.push(id);
        expect(request.merge).toBe(true);
        return { _tag: id === failing ? "Failure" : "Success" };
      },
    };
    const result = await renameWorkstreamThreads([], input, options);
    expect(result).toEqual({ missing: [], recordError: true });
    expect(events).toEqual(
      failing === organizer ? ["tags", organizer] : ["tags", organizer, other],
    );
    if (result.recordError) {
      const merge = renameMerge("New", true, { name: "New", merge: input.merge }, false);
      expect(merge).toBe(true);
      expect((await renameWorkstreamThreads([], { ...input, merge }, options)).recordError).toBe(
        true,
      );
    }
  }
});

it("refuses rename before moving members when the chat authority cannot be reached", async () => {
  const authority = EnvironmentId.make("lead-machine");
  let moved = false;
  const result = await renameWorkstreamThreads(
    [],
    { from: "Old", to: "New", merge: false },
    {
      organizer: authority,
      machines: [authority],
      available: async () => false,
      move: async () => {
        moved = true;
        return [];
      },
      rename: async () => ({ _tag: "Success" }),
    },
  );
  expect(result.recordError).toBe(true);
  expect(moved).toBe(false);
});

it("reports offline members before moving tags or chat records, and renames tags without an organizer", async () => {
  const local = EnvironmentId.make("local"),
    offline = EnvironmentId.make("offline");
  const threads = [local, offline].map((environmentId) => ({
    environmentId,
    threadId: ThreadId.make(environmentId),
    tags: ["ws:Old"],
  }));
  const events: string[] = [];
  const options = {
    organizer: local,
    machines: [local],
    move: async () => {
      events.push("tags");
      return [];
    },
    rename: async () => {
      events.push("records");
      return { _tag: "Success" };
    },
  };
  expect(
    await renameWorkstreamThreads(threads, { from: "Old", to: "New", merge: false }, options),
  ).toEqual({ missing: [threads[1]], recordError: false });
  expect(events).toEqual([]);
  expect(
    await renameWorkstreamThreads(
      [threads[0]!],
      { from: "Old", to: "New", merge: false },
      { ...options, organizer: null },
    ),
  ).toEqual({ missing: [], recordError: false });
  expect(events).toEqual(["tags"]);
});

it("moves parked draft assignments on rename and merge without restoring discarded drafts", async () => {
  using stack = new DisposableStack();
  vi.stubGlobal("window", { localStorage: createMemoryStorage() });
  stack.defer(() => vi.unstubAllGlobals());
  const { clearWorkstreamDraftAssignment, useWorkstreamDrafts } = await import("./actionState");
  const previous = useWorkstreamDrafts.getState();
  stack.defer(() => useWorkstreamDrafts.setState(previous, true));
  const unrelated = { name: "old" };
  const destination = { name: "New" };
  useWorkstreamDrafts.setState({
    assignments: dictionary({
      first: { name: "Old" },
      second: { name: "Old" },
      discarded: { name: "Old" },
      unrelated,
      destination,
    }),
  });
  clearWorkstreamDraftAssignment("discarded");
  useWorkstreamDrafts.getState().renameWorkstream("Old", "Renamed", false, "source");
  expect(useWorkstreamDrafts.getState().assignments.first?.name).toBe("Renamed");
  useWorkstreamDrafts.getState().renameWorkstream("Renamed", "New", true, "target");
  const { assignments } = useWorkstreamDrafts.getState();
  expect(assignments.first?.name).toBe("New");
  expect(assignments.second?.name).toBe("New");
  expect(assignments.unrelated).toBe(unrelated);
  expect(assignments.destination).toBe(destination);
  expect(assignments.discarded).toBeUndefined();
  await useWorkstreamDrafts.persist.rehydrate();
  expect(useWorkstreamDrafts.getState().assignments).toEqual(assignments);
});
