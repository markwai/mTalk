import type { EnvironmentId, WorkstreamThread } from "@t3tools/contracts";
import { readWorkstreamTag, workstreamTagChanges } from "@t3tools/client-runtime/mtalk/workstreams";
type Thread = Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">;
export async function moveWorkstreamThreads(
  threads: readonly Thread[],
  name: string | null | undefined,
  automatic: boolean,
  options: {
    enabled: () => boolean;
    tags: (thread: Thread) => readonly string[];
    tag: (thread: Thread, change: { tag: string; enabled: boolean }) => Promise<{ _tag: string }>;
    forget: (threads: readonly Thread[]) => Promise<unknown>;
  },
) {
  name = typeof name === "string" ? name.trim() : name;
  const failed: (typeof threads)[number][] = [];
  const succeeded: Thread[] = [];
  for (const t of threads) {
    if (automatic && !options.enabled()) break;
    const tags = options.tags(t);
    if (automatic && readWorkstreamTag(tags) !== undefined) continue;
    let ok = true;
    for (const change of workstreamTagChanges(tags, name, automatic)) {
      const r = await options.tag(t, change);
      if (r._tag !== "Success") {
        ok = false;
        break;
      }
    }
    // An owner action that needed no tag change still clears the organizer's record, so "Let
    // the rules place it" re-asks a thread the model left ungrouped.
    if (!ok) failed.push(t);
    else succeeded.push(t);
  }
  if (!automatic && succeeded.length) await options.forget(succeeded).catch(() => undefined);
  return failed;
}

export async function renameWorkstreamThreads(
  threads: readonly Thread[],
  input: { from: string; to: string; merge: boolean },
  options: {
    organizer: EnvironmentId | null;
    available?: (id: EnvironmentId) => Promise<boolean>;
    machines: readonly EnvironmentId[];
    move: (threads: readonly Thread[], name: string) => Promise<readonly Thread[]>;
    rename: (
      id: EnvironmentId,
      input: { from: string; to: string; merge: boolean },
    ) => Promise<{ _tag: string }>;
  },
) {
  const organizer = options.organizer;
  const unavailable = threads.filter((t) => !options.machines.includes(t.environmentId));
  if (unavailable.length) return { missing: unavailable, recordError: false };
  if (organizer && !options.machines.includes(organizer))
    return { missing: threads, recordError: true };
  if (organizer && options.available && !(await options.available(organizer)))
    return { missing: threads, recordError: true };
  const missing = await options.move(threads, input.to);
  if (missing.length) return { missing, recordError: false };
  if (!organizer) return { missing, recordError: false };
  const result = await options.rename(organizer, input).catch(() => null);
  if (result?._tag !== "Success") return { missing, recordError: true };
  for (const id of options.machines)
    if (id !== organizer) {
      const record = await options.rename(id, input).catch(() => null);
      if (record?._tag !== "Success") return { missing, recordError: true };
    }
  return { missing, recordError: false };
}

export function renameMerge(
  target: string | null | undefined,
  confirm: boolean,
  retry: { name: string | null | undefined; merge: boolean },
  exists: boolean,
) {
  return confirm && Object.is(target, retry.name) ? retry.merge : exists;
}
