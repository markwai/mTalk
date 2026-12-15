import { launchedWorkstream } from "@t3tools/shared/mtalk/workstreamChat";
import { workstreamGoal } from "@t3tools/client-runtime/mtalk/workstreamModel";
import { useStableCallback } from "../../hooks/useStableCallback";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { useContext, useEffect, useRef } from "react";
import {
  threadKey,
  placementPrepass,
  readWorkstreamTag,
  shouldPlace,
  placementEligible,
  placementDue,
  coveredActivity,
  briefTrigger,
  workstreamNames,
  goalLinePlan,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { getClientSettings } from "../../hooks/useSettings";
import { commands, useWorkstreamState, refreshWorkstreamStatus } from "./state";
import { useWorkstreams } from "./hooks";
import { useWorkstreamMoves } from "./operations";
import {
  machineState,
  PlacementRunner,
  briefContext,
  chunks,
  readDigestChunks,
  briefWriteState,
  briefReadState,
  briefReadPlan,
  failBriefReads,
  briefDigestsReady,
  placementInputThreads,
} from "./engineHelpers";
import { answersSent, receivedSuggestions, suggestionRequest } from "./suggestions.logic";

export function WorkstreamEngine() {
  const data = useWorkstreams();
  const ids = useConnectedEnvironmentIds();
  const registry = useContext(RegistryContext);
  const permitted = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const status = useStableCallback(useAtomCommand(commands.status, { reportFailure: false }));
  const readEvidence = useStableCallback(
    useAtomCommand(commands.evidence, { reportFailure: false }),
  );
  const digest = useStableCallback(useAtomCommand(commands.digest, { reportFailure: false }));
  const place = useStableCallback(useAtomCommand(commands.place, { reportFailure: false }));
  const readBrief = useStableCallback(useAtomCommand(commands.briefRead, { reportFailure: false }));
  const writeBrief = useStableCallback(
    useAtomCommand(commands.briefWrite, { reportFailure: false }),
  );
  const goals = useStableCallback(useAtomCommand(commands.goals, { reportFailure: false }));
  const suggest = useStableCallback(useAtomCommand(commands.suggestions, { reportFailure: false }));
  const move = useWorkstreamMoves();
  const suggestRunning = useRef(false);
  const suggestAttempt = useRef<{ covers: string; at: number } | null>(null);
  const suggestOrganizer = useRef<EnvironmentId | null>(null);
  const goalsRunning = useRef(false);
  const goalAttempts = useRef(new Map<string, { covers: string; at: number }>());
  const goalOrganizer = useRef<EnvironmentId | null>(null);
  const running = useRef(false);
  const placementRunner = useRef(new PlacementRunner());
  const evidenceCovered = useRef(new Map<string, string>());
  const digestCovered = useRef(new Map<string, string>());
  const retryAt = useRef(new Map<string, number>());
  const reading = useRef(new Set<EnvironmentId>());
  const briefReads = useRef(new Map<string, number>());
  const readingBriefs = useRef(false);
  const connectedBefore = useRef<readonly EnvironmentId[]>([]);
  const organizerBefore = useRef<EnvironmentId | null>(null);
  const membershipRunning = useRef(new Set<string>());
  const membershipRetry = useRef(new Map<string, number>());
  const observed = useRef(new Map<string, { signature: string; at: number }>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- durable launch evidence assigns a lead's new threads even while cheap models are unavailable
  useEffect(() => {
    if (!data.enabled) return;
    for (const thread of data.threads) {
      const name = launchedWorkstream(thread, data.threads);
      const key = threadKey(thread);
      if (
        name &&
        !thread.excluded &&
        !thread.scheduled &&
        thread.automaticEligible &&
        !membershipRunning.current.has(key) &&
        (membershipRetry.current.get(key) ?? 0) <= Date.now()
      ) {
        membershipRunning.current.add(key);
        void move([thread], name)
          .then(() => {
            membershipRetry.current.set(key, Date.now() + 30_000);
          })
          .finally(() => membershipRunning.current.delete(key));
      }
    }
  }, [data.enabled, data.threads, move]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a client clock evaluates age thresholds; no server work runs without a client
  useEffect(() => {
    if (!data.enabled) return;
    const timer = setInterval(() => useWorkstreamState.setState({ now: Date.now() }), 30_000);
    return () => clearInterval(timer);
  }, [data.enabled]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- provider and permission changes elect one organizer across all devices
  useEffect(() => {
    if (!data.enabled) return;
    let cancelled = false;
    let generation = 0;
    const refresh = () => {
      generation += 1;
      const request = generation;
      void Promise.all(
        ids.map(async (id) => ({ id, result: await status({ environmentId: id, input: {} }) })),
      ).then((responses) => {
        if (cancelled || request !== generation) return;
        useWorkstreamState.setState((s) => {
          const machineStatuses = new Map(s.machineStatuses);
          for (const { id, result } of responses)
            // A failed call keeps the last-known status; a machine that never answered stays absent.
            if (result._tag === "Success") machineStatuses.set(id, result.value);
          return { machineStatuses, ...machineState(machineStatuses, ids, permitted) };
        });
      });
    };
    const unsubscribe = registry.subscribe(
      environmentPresentations.providersByEnvironmentAtom,
      refresh,
    );
    const settings = ids.map((id) =>
      registry.subscribe(serverEnvironment.settingsValueAtom(id), refresh),
    );
    const onFailure = useWorkstreamState.subscribe((state, previous) => {
      if (state.statusRevision !== previous.statusRevision) refresh();
    });
    const timer = setInterval(() => {
      const state = useWorkstreamState.getState();
      if (ids.some((id) => state.machineStatuses.get(id)?.state === "paused")) refresh();
    }, 60_000);
    refresh();
    return () => {
      cancelled = true;
      clearInterval(timer);
      onFailure();
      for (const stop of settings) stop();
      unsubscribe();
    };
  }, [data.enabled, ids, permitted, registry, status]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only changed shells need bounded evidence and digest reads; successful chunks retain coverage
  useEffect(() => {
    if (!data.enabled) return;
    const signatures = new Map(
      data.shells.map((t) => [
        threadKey({ environmentId: t.environmentId, threadId: t.id }),
        `${t.title}:${t.latestUserAuthoredMessageAt ?? t.latestUserMessageAt}:${t.latestRun?.completedAt}:${t.latestRun?.status}:${t.source.pendingRuntimeRequest?.id}:${t.source.pendingRuntimeRequest?.kind}:${t.hasActionableProposedPlan}:${t.settledAt}`,
      ]),
    );
    for (const id of ids) {
      if (reading.current.has(id)) continue;
      const threads = data.threads.filter((t) => t.environmentId === id && !t.excluded);
      const changedEvidence = threads.filter(
        (t) => evidenceCovered.current.get(threadKey(t)) !== signatures.get(threadKey(t)),
      );
      const changedDigests = threads.filter(
        (t) => digestCovered.current.get(threadKey(t)) !== signatures.get(threadKey(t)),
      );
      if (!changedEvidence.length && !changedDigests.length) continue;
      reading.current.add(id);
      void (async () => {
        if (changedEvidence.length && data.now >= (retryAt.current.get(`e:${id}`) ?? 0)) {
          for (const chunk of chunks(changedEvidence)) {
            const result = await readEvidence({
              environmentId: id,
              input: { threadIds: chunk.map((t) => t.threadId) },
            });
            if (result._tag !== "Success") {
              retryAt.current.set(`e:${id}`, Date.now() + 300_000);
              break;
            }
            for (const t of chunk)
              evidenceCovered.current.set(threadKey(t), signatures.get(threadKey(t)) ?? "");
            const keys = new Set(chunk.map(threadKey));
            useWorkstreamState.setState((s) => ({
              evidence: [...s.evidence.filter((e) => !keys.has(threadKey(e))), ...result.value],
            }));
          }
        }
        if (changedDigests.length && data.now >= (retryAt.current.get(`d:${id}`) ?? 0)) {
          const succeeded = await readDigestChunks(
            changedDigests,
            async (chunk) => {
              const result = await digest({
                environmentId: id,
                input: { threadIds: chunk.map((t) => t.threadId) },
              });
              return result._tag === "Success"
                ? { ok: true as const, value: result.value }
                : { ok: false as const };
            },
            (chunk, value) => {
              for (const t of chunk)
                digestCovered.current.set(threadKey(t), signatures.get(threadKey(t)) ?? "");
              const keys = new Set(chunk.map(threadKey));
              useWorkstreamState.setState((s) => ({
                digests: [...s.digests.filter((d) => !keys.has(threadKey(d))), ...value],
                digestMachines: new Map(s.digestMachines).set(id, "ready"),
                digestMissing: new Set([
                  ...[...s.digestMissing].filter((k) => !keys.has(k)),
                  ...[...keys].filter((k) => !value.some((d) => threadKey(d) === k)),
                ]),
              }));
            },
          );
          if (!succeeded) {
            retryAt.current.set(`d:${id}`, Date.now() + 300_000);
            useWorkstreamState.setState((s) => ({
              digestMachines: new Map(s.digestMachines).set(id, "failed"),
            }));
          }
        }
      })().finally(() => reading.current.delete(id));
    }
  }, [data.enabled, ids, data.shells, data.threads, data.now, readEvidence, digest]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconnections invalidate successful brief reads before reading the reconnected machines
  useEffect(() => {
    for (const id of ids) {
      if (
        connectedBefore.current.includes(id) &&
        (id !== data.organizer || id === organizerBefore.current)
      )
        continue;
      for (const key of briefReads.current.keys())
        if (JSON.parse(key)[0] === id) briefReads.current.delete(key);
      retryAt.current.delete(`b:${id}`);
      useWorkstreamState.setState((s) => ({
        briefMissing: new Map([...s.briefMissing].filter(([, machine]) => machine !== id)),
      }));
    }
    connectedBefore.current = ids;
    organizerBefore.current = data.organizer;
  }, [ids, data.organizer]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bounded brief reads refresh stale page opens and refused writes without model calls
  useEffect(() => {
    if (!data.enabled || readingBriefs.current) return;
    const { requests, due, rechecks } = briefReadPlan(
      data.workstreams.map((w) => w.name),
      [...data.machineStatuses.keys()],
      ids,
      briefReads.current,
      retryAt.current,
      data.briefRechecks,
      data.now,
    );
    if (!requests.length && !due.size) return;
    readingBriefs.current = true;
    useWorkstreamState.setState((s) => {
      const briefRechecks = new Map(s.briefRechecks);
      for (const [name, request] of due)
        if (briefRechecks.get(name) === request) briefRechecks.set(name, rechecks.get(name)!);
      return { briefRechecks };
    });
    void Promise.all(
      requests.map(async ({ id, names }) => {
        for (const name of names) {
          const result = await readBrief({ environmentId: id, input: { name } });
          if (result._tag !== "Success") {
            failBriefReads(
              briefReads.current,
              retryAt.current,
              id,
              names.slice(names.indexOf(name)),
              Date.now(),
            );
            break;
          }
          briefReads.current.set(JSON.stringify([id, name]), Date.now());
          useWorkstreamState.setState((s) => briefReadState(name, id, result.value, s));
        }
      }),
    ).finally(() => {
      readingBriefs.current = false;
    });
  }, [
    data.enabled,
    data.workstreams,
    data.machineStatuses,
    data.briefRechecks,
    data.now,
    ids,
    readBrief,
  ]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an owner message changes a thread's digest; the organizer then rewrites that thread's goal line
  useEffect(() => {
    const organizer = data.organizer;
    if (!data.enabled || !organizer || !permitted.has(organizer) || goalsRunning.current) return;
    if (goalOrganizer.current !== organizer) {
      // Goal lines live on the organizer, so another organizer starts from its own store.
      goalOrganizer.current = organizer;
      goalAttempts.current.clear();
      useWorkstreamState.setState({ goalLines: new Map(), goalLinesRead: new Set() });
      return;
    }
    if (data.now < (retryAt.current.get(`g:${organizer}`) ?? 0)) return;
    const plan = goalLinePlan({
      threads: data.threads,
      digests: data.digests,
      lines: data.goalLines,
      read: data.goalLinesRead,
      attempts: goalAttempts.current,
      now: data.now,
    });
    if (!plan.read.length && (!plan.label.length || data.organizerStatus?.state !== "ready"))
      return;
    goalsRunning.current = true;
    void goals({ environmentId: organizer, input: plan })
      .then((result) => {
        // Cleared before the store update, so the render it causes can start the next batch.
        goalsRunning.current = false;
        if (result._tag !== "Success") {
          retryAt.current.set(`g:${organizer}`, Date.now() + 300_000);
          return;
        }
        if (plan.label.length && !result.value.labeled && data.organizerStatus?.state === "ready")
          refreshWorkstreamStatus();
        for (const t of plan.label)
          goalAttempts.current.set(threadKey(t), { covers: t.covers, at: Date.now() });
        useWorkstreamState.setState((s) => {
          const goalLines = new Map(s.goalLines);
          for (const line of result.value.goals) goalLines.set(threadKey(line), line);
          const goalLinesRead = new Set(s.goalLinesRead);
          for (const ref of plan.read) goalLinesRead.add(threadKey(ref));
          return { goalLines, goalLinesRead };
        });
      })
      .finally(() => {
        goalsRunning.current = false;
      });
  }, [
    data.enabled,
    data.organizer,
    data.organizerStatus,
    data.threads,
    data.digests,
    data.goalLines,
    data.goalLinesRead,
    data.now,
    permitted,
    goals,
  ]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new goal line among ungrouped threads changes what belongs together; the organizer then rewrites its suggestions
  useEffect(() => {
    const organizer = data.organizer;
    if (!data.enabled || !organizer || !permitted.has(organizer) || suggestRunning.current) return;
    if (suggestOrganizer.current !== organizer) {
      // Suggestions live on the organizer, like goal lines.
      suggestOrganizer.current = organizer;
      suggestAttempt.current = null;
      useWorkstreamState.setState({ suggestions: [], suggestionsCovers: null });
      return;
    }
    if (data.now < (retryAt.current.get(`s:${organizer}`) ?? 0)) return;
    const workstreamGoals: Record<string, string | null | undefined> = Object.create(null);
    for (const w of data.workstreams)
      workstreamGoals[w.name] = workstreamGoal(data.goals, data.briefs, w.name);
    const request = suggestionRequest({
      covers: data.suggestionsCovers,
      organizerReady: data.organizerStatus?.state === "ready",
      connected: ids,
      ungrouped: data.ungrouped,
      threads: data.threads,
      workstreams: data.workstreams,
      workstreamGoals,
      digests: data.digests,
      digestMissing: data.digestMissing,
      digestMachines: data.digestMachines,
      goalLines: data.goalLines,
      goalLinesRead: data.goalLinesRead,
      goalAttempts: goalAttempts.current,
      attempt: suggestAttempt.current,
      now: data.now,
    });
    if (!request) return;
    const write = request.covers !== "";
    suggestRunning.current = true;
    const asked = answersSent();
    void suggest({ environmentId: organizer, input: request })
      .then((result) => {
        suggestRunning.current = false;
        if (result._tag !== "Success") {
          retryAt.current.set(`s:${organizer}`, Date.now() + 300_000);
          return;
        }
        const suggestions = receivedSuggestions(asked, result.value.suggestions);
        if (!suggestions) return;
        // The organizer refuses to regroup more than once in ten minutes; ask again after that.
        if (write && result.value.covers !== request.covers) refreshWorkstreamStatus();
        if (write) suggestAttempt.current = { covers: request.covers, at: Date.now() };
        useWorkstreamState.setState({ suggestions, suggestionsCovers: result.value.covers });
      })
      .finally(() => {
        suggestRunning.current = false;
      });
  }, [
    data.enabled,
    data.organizer,
    data.organizerStatus,
    data.ungrouped,
    data.workstreams,
    data.briefs,
    data.goals,
    data.threads,
    data.digests,
    data.digestMissing,
    data.digestMachines,
    data.goalLines,
    data.goalLinesRead,
    data.suggestionsCovers,
    data.now,
    ids,
    permitted,
    suggest,
  ]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- live activity schedules placement and briefs with persistent server duplicate refusal
  useEffect(() => {
    if (
      !data.enabled ||
      !data.organizer ||
      !permitted.has(data.organizer) ||
      !data.status ||
      data.organizerStatus?.mode === "manual" ||
      running.current
    )
      return;
    running.current = true;
    const now = data.now;
    const seen = observed.current;
    const placementSignature = data.threads
      .filter((t) => placementEligible(t, now) && readWorkstreamTag(t.tags) === undefined)
      .map((t) => threadKey(t))
      .sort()
      .join(";");
    if (seen.get("placement-run")?.signature !== placementSignature)
      seen.set("placement-run", { signature: placementSignature, at: now });
    const nameSet = JSON.stringify(workstreamNames(data.threads));
    const remembered = new Map(
      (data.organizerStatus?.placements ?? []).map((p) => [threadKey(p), p]),
    );
    const candidates = data.threads.filter((t) =>
      shouldPlace(t, remembered.get(threadKey(t)), now, nameSet),
    );
    const rules = placementPrepass(data.threads, data.accounts, now).filter((r) =>
      placementEligible(r.thread, now),
    );
    const organizer = data.organizer;
    const run = async () => {
      if (
        placementDue(true, now, seen.get("placement-run")!.at) &&
        (data.organizerStatus?.state === "ready" ? candidates.length || rules.length : rules.length)
      ) {
        const eligibleKeys = new Set(
          data.threads.filter((t) => placementEligible(t, now)).map(threadKey),
        );
        const signature = JSON.stringify([
          organizer,
          nameSet,
          candidates.map((t) => [threadKey(t), t.messageCount]),
          rules.map((r) => [threadKey(r.thread), r.name]),
        ]);
        await placementRunner.current.run(
          signature,
          now,
          async () => {
            const result = await place({
              environmentId: organizer,
              input: {
                threads: placementInputThreads(data.threads, data.digests),
                accounts: data.accounts,
                digests: data.digests.filter((d) => eligibleKeys.has(threadKey(d))),
              },
            });
            return result._tag === "Success" ? result.value : null;
          },
          async (result) => {
            if (!getClientSettings().workstreamsEnabled) return;
            for (const p of result.placements) {
              const t = data.threads.find((t) => threadKey(t) === threadKey(p));
              if (t && p.name !== null && readWorkstreamTag(t.tags) === undefined)
                await move([t], p.name, true);
            }
            const latest = await status({ environmentId: organizer, input: {} });
            if (latest._tag === "Success")
              useWorkstreamState.setState((s) => {
                const machineStatuses = new Map(s.machineStatuses).set(organizer, latest.value);
                return { machineStatuses, ...machineState(machineStatuses, ids, permitted) };
              });
          },
        );
      }
      for (const w of data.workstreams) {
        if (!getClientSettings().workstreamsEnabled) return;
        const current = useWorkstreamState.getState();
        if (current.organizer !== organizer || current.organizerStatus?.state !== "ready") return;
        if (now - (current.briefAttempts.get(w.name) ?? 0) < 600_000) continue;
        const newest = w.threads
          .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 12);
        if (!briefDigestsReady(w.threads, current, ids)) continue;
        const activity = coveredActivity(w.threads, w.prs, w.lanes);
        const key = `brief:${w.name}`;
        const signature = JSON.stringify(activity);
        if (seen.get(key)?.signature !== signature) seen.set(key, { signature, at: now });
        if (
          !briefTrigger({
            enabled: true,
            name: w.name,
            settled: w.section === "settled",
            brief: current.briefs[w.name] ?? null,
            activity,
            now,
            changedAt: seen.get(key)!.at,
          })
        )
          continue;
        useWorkstreamState.setState((s) => ({
          briefAttempts: new Map(s.briefAttempts).set(w.name, now),
        }));
        const context = briefContext(newest, current.digests, ids);
        const result = await writeBrief({
          environmentId: organizer,
          input: {
            name: w.name,
            activity,
            ...context,
            prs: w.prs,
            refresh: false,
          },
        });
        if (result._tag !== "Success") refreshWorkstreamStatus();
        useWorkstreamState.setState((s) =>
          briefWriteState(w.name, result._tag === "Success" ? result.value : null, s),
        );
      }
    };
    void run().finally(() => {
      running.current = false;
    });
  }, [data, ids, permitted, place, move, status, writeBrief]);
  return null;
}
