import { T, part, plural, useGT } from "gt-react";
import { useState } from "react";
import {
  AuthOrchestrationOperateScope,
  WORKSTREAM_SUGGESTION_THREAD_LIMIT,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  readWorkstreamTag,
  threadKey,
  validWorkstreamName,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Textarea } from "../../components/ui/textarea";
import { randomUUID } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { dictionary } from "./dictionary";
import { useWorkstreams } from "./hooks";
import { snapshotMember, snapshotPrs } from "./model";
import { useWorkstreamMoves } from "./operations";
import { commands, refreshWorkstreamStatus, useWorkstreamState, type BuildDraft } from "./state";

const toggled = <A,>(set: ReadonlySet<A>, value: A, on: boolean) => {
  const next = new Set(set);
  if (on) next.add(value);
  else next.delete(value);
  return next;
};

/** Counts plan requests and what closes them, so only an answer still wanted becomes the plan. */
let planRequests = 0;
const nextPlanRequest = () => {
  planRequests += 1;
  return planRequests;
};
const newestPlanRequest = () => planRequests;

/**
 * The owner describes work; the organizer answers with one workstream to make: existing threads to
 * gather and new threads to start. Nothing moves or starts until the owner creates it.
 */
export function BuildWorkstream() {
  const data = useWorkstreams();
  const gt = useGT();
  const projects = useProjects();
  const ids = useConnectedEnvironmentIds();
  const permitted = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const plan = useAtomCommand(commands.build, { reportFailure: false });
  const snapshot = useAtomCommand(commands.snapshot, { reportFailure: false });
  const send = useAtomCommand(commands.send, { reportFailure: false });
  const move = useWorkstreamMoves();
  const [text, setText] = useState("");
  const draft = data.buildDraft;
  const setDraft = (buildDraft: BuildDraft | null) => useWorkstreamState.setState({ buildDraft });
  const [planning, setPlanning] = useState(false);
  const [planFailed, setPlanFailed] = useState(false);
  const organizer = data.organizer;
  const ready = data.organizerStatus?.state === "ready";
  // A plan already on screen stays, with its Discard, while the organizer's model is away.
  if (!organizer || !permitted.has(organizer) || (!draft && !ready)) return null;
  const available = projects.filter(
    (p) => ids.includes(p.environmentId) && permitted.has(p.environmentId) && !p.isScratch,
  );
  const keyOf = (p: (typeof available)[number]) => `${p.environmentId}:${p.id}`;
  const project = available.find((p) => keyOf(p) === draft?.projectKey);
  const shellOf = (t: { environmentId: string; threadId: string }) =>
    data.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId);
  const machineLabel = (environmentId: (typeof ids)[number]) =>
    data.environments.presentationById.get(environmentId)?.entry.target.label ??
    gt`Unknown machine`;
  // A new thread uses the model of the newest thread the owner started in that project.
  const started = new Map(
    draft && project
      ? data.threads
          .filter((t) => !t.excluded && !t.scheduled && t.environmentId === project.environmentId)
          .map((t) => [t.threadId, t.updatedAt])
      : [],
  );
  const modelSelection = project
    ? (data.shells
        .filter(
          (s) =>
            s.environmentId === project.environmentId &&
            s.projectId === project.id &&
            started.has(s.id),
        )
        .toSorted((a, b) => started.get(b.id)!.localeCompare(started.get(a.id)!))[0]
        ?.modelSelection ?? project.defaultModelSelection)
    : null;
  const ask = async () => {
    const request = nextPlanRequest();
    setPlanning(true);
    setPlanFailed(false);
    const candidates = data.threads
      .filter(
        (t) =>
          !t.excluded &&
          !t.scheduled &&
          !t.settledAt &&
          !t.snoozed &&
          t.automaticEligible !== false &&
          data.goalLines.has(threadKey(t)),
      )
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, WORKSTREAM_SUGGESTION_THREAD_LIMIT);
    const result = await plan({
      environmentId: organizer,
      input: {
        text: text.trim(),
        threads: candidates.map((t) => {
          const current = readWorkstreamTag(t.tags);
          return {
            environmentId: t.environmentId,
            threadId: t.threadId,
            goal: data.goalLines.get(threadKey(t))!.goal,
            project: t.project,
            ...(typeof current === "string" ? { workstream: current } : {}),
          };
        }),
        existing: data.workstreams
          .filter((w) => w.section !== "settled")
          .slice(0, 200)
          .map((w) => ({
            name: w.name,
            goal: data.goals[w.name] ?? data.briefs[w.name]?.goal ?? "",
          })),
      },
    });
    setPlanning(false);
    // The plan lives in the store, so an answer can arrive after the page was left and reopened.
    // Only the newest request may answer, and Create and Discard each close the request before
    // them, so a late answer never replaces a plan that ran or brings back one that is gone.
    if (request !== newestPlanRequest()) return;
    const standing = useWorkstreamState.getState().buildDraft;
    const made = result._tag === "Success" ? result.value.plan : null;
    if (!made || (!made.threads.length && !made.start.length)) {
      refreshWorkstreamStatus();
      setPlanFailed(true);
      return;
    }
    // New threads start where most of the gathered work already lives.
    const homes = made.threads.flatMap((t) => {
      const shell = shellOf(t);
      const home = available.find(
        (p) => p.environmentId === t.environmentId && p.id === shell?.projectId,
      );
      return home ? [keyOf(home)] : [];
    });
    const preferred = homes.toSorted(
      (a, b) => homes.filter((k) => k === b).length - homes.filter((k) => k === a).length,
    )[0];
    const before = standing?.projectKey;
    setDraft({
      plan: made,
      name: made.name,
      projectKey:
        preferred ??
        (available.some((p) => keyOf(p) === before)
          ? before!
          : available[0]
            ? keyOf(available[0])
            : ""),
      gather: new Set(made.threads.map(threadKey)),
      start: new Set(made.start.map((_, index) => index)),
      sendIds: made.start.map(() => randomUUID()),
      state: "planned",
      refusal: "",
    });
  };
  const starting = draft ? draft.plan.start.filter((_, index) => draft.start.has(index)) : [];
  const creating = draft?.state === "creating";
  const attempted = !!draft && draft.state !== "planned";
  const frozen = planning || attempted;
  const apply = async () => {
    if (!draft) return;
    const name = draft.name.trim();
    // Create outlives this page, so it only ever updates the plan it was started for.
    const settle = (next: Pick<BuildDraft, "state" | "refusal"> | null) =>
      useWorkstreamState.setState((s) =>
        s.buildDraft?.plan === draft.plan
          ? { buildDraft: next && { ...s.buildDraft, ...next } }
          : {},
      );
    nextPlanRequest();
    settle({ state: "creating", refusal: "" });
    let refusal = "";
    const gathered = data.threads.filter((t) => draft.gather.has(threadKey(t)));
    const current = data.workstreams.find((w) => w.name === name);
    // Everything that carries the name after the move, so an existing workstream keeps its members.
    const members = [
      ...(current?.threads ?? []).filter((t) => !draft.gather.has(threadKey(t))),
      ...gathered,
    ];
    const save = (machine: EnvironmentId, adoptGoal: boolean) =>
      snapshot({
        environmentId: machine,
        input: {
          name,
          goal: data.goals[name] ?? data.briefs[name]?.goal ?? draft.plan.goal,
          members: members.slice(0, 300).map((t) =>
            snapshotMember(t, {
              digest: data.digests.find((d) => threadKey(d) === threadKey(t)),
              projectId: shellOf(t)?.projectId ?? null,
              machine: machineLabel(t.environmentId),
              reachable: t.environmentId === machine,
            }),
          ),
          ...(current ? { prs: snapshotPrs(current.lanes) } : {}),
          ...(adoptGoal ? { adoptGoal } : {}),
        },
      });
    let failed = (await move(gathered, name)).length > 0;
    // The organizer keeps the plan's goal, so it outlives this page and reaches other devices.
    if (!failed) failed = (await save(organizer, true))._tag !== "Success";
    if (!failed && starting.length) {
      // The machine that starts the threads reads the workstream from its own snapshot.
      if (project && project.environmentId !== organizer)
        failed = (await save(project.environmentId, false))._tag !== "Success";
      for (const [index, thread] of draft.plan.start.entries()) {
        if (failed || !project || !draft.start.has(index)) continue;
        const sent = await send({
          environmentId: project.environmentId,
          input: {
            name,
            sendId: draft.sendIds[index]!,
            target: { type: "new" },
            message: { text: thread.prompt, attachments: [] },
            projectId: project.id,
            ...(modelSelection ? { modelSelection } : {}),
          },
        });
        failed = sent._tag !== "Success" || sent.value.status === "refused";
        if (sent._tag === "Success" && failed) refusal = sent.value.why;
      }
    }
    if (failed) {
      settle({ state: "failed", refusal });
      return;
    }
    // As on the organizer: the plan's goal stands only where the workstream has none.
    useWorkstreamState.setState((s) => ({
      goals: s.briefs[name]
        ? s.goals
        : dictionary<string | null>(s.goals, { [name]: s.goals[name] ?? draft.plan.goal }),
    }));
    settle(null);
    setText("");
  };
  return (
    <section className="min-w-0 space-y-2 rounded-lg border bg-card p-4">
      <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        <T>Build a workstream</T>
      </h2>
      <Textarea
        aria-label={gt`Describe the work`}
        placeholder={gt`Describe work to gather and carry forward. Existing threads are pulled in and new ones are proposed.`}
        value={text}
        maxLength={4000}
        // Read-only while planning, so the keyboard focus that asked for the plan is not lost.
        readOnly={planning}
        disabled={attempted}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            (event.metaKey || event.ctrlKey) &&
            text.trim() &&
            !planning &&
            ready
          )
            void ask();
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={frozen || !ready || !text.trim()} onClick={() => void ask()}>
          {planning ? gt`Planning…` : draft ? gt`Plan again` : gt`Plan workstream`}
        </Button>
        {planFailed ? (
          <span role="alert" className="text-xs text-destructive">
            <T>Could not plan this. Try again.</T>
          </span>
        ) : null}
      </div>
      <div aria-live="polite">
        {draft ? (
          <div className="space-y-3 rounded-md border border-dashed p-3">
            {draft.plan.goal ? <p className="text-sm font-medium">{draft.plan.goal}</p> : null}
            <Input
              aria-label={gt`Workstream name`}
              value={draft.name}
              disabled={frozen}
              maxLength={60}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
            {draft.plan.threads.length ? (
              <div className="space-y-1.5">
                <p className="text-xs text-muted-foreground">
                  <T>Existing threads to gather</T>
                </p>
                {draft.plan.threads.map((ref) => {
                  const thread = data.threads.find((t) => threadKey(t) === threadKey(ref));
                  if (!thread) return null;
                  const current = readWorkstreamTag(thread.tags);
                  return (
                    <label key={threadKey(ref)} className="flex items-start gap-2 text-sm">
                      <Checkbox
                        disabled={frozen}
                        checked={draft.gather.has(threadKey(ref))}
                        onCheckedChange={(checked) =>
                          setDraft({
                            ...draft,
                            gather: toggled(draft.gather, threadKey(ref), checked === true),
                          })
                        }
                      />
                      <span className="min-w-0">
                        {data.goalLines.get(threadKey(ref))?.goal ?? thread.title}
                        <span className="block text-xs text-muted-foreground">
                          {typeof current === "string"
                            ? gt`Now in ${{ name: current }}`
                            : gt`Ungrouped`}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : null}
            {draft.plan.start.length ? (
              <div className="space-y-1.5">
                <p className="text-xs text-muted-foreground">
                  <T>New threads to start</T>
                </p>
                {draft.plan.start.map((thread, index) => (
                  // oxlint-disable-next-line react/no-array-index-key -- the plan's order is the only identity a proposed thread has
                  <label key={index} className="flex items-start gap-2 text-sm">
                    <Checkbox
                      disabled={frozen}
                      checked={draft.start.has(index)}
                      onCheckedChange={(checked) =>
                        setDraft({ ...draft, start: toggled(draft.start, index, checked === true) })
                      }
                    />
                    <span className="min-w-0">
                      {thread.title || thread.prompt.split("\n")[0]}
                      <span className="block text-xs whitespace-pre-wrap text-muted-foreground">
                        {thread.prompt}
                      </span>
                    </span>
                  </label>
                ))}
                {starting.length ? (
                  <Select
                    value={draft.projectKey}
                    disabled={frozen}
                    onValueChange={(value) => {
                      if (value) setDraft({ ...draft, projectKey: value });
                    }}
                  >
                    <SelectTrigger aria-label={gt`Machine and project`}>
                      <SelectValue>
                        {project
                          ? `${project.title} · ${machineLabel(project.environmentId)}${modelSelection ? ` · ${modelSelection.model}` : ""}`
                          : gt`Choose a project`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {available.map((p) => (
                        <SelectItem key={keyOf(p)} value={keyOf(p)}>
                          {p.title} · {machineLabel(p.environmentId)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : null}
                {starting.length && project && !modelSelection ? (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      No model is known for this project yet. Pick another project, or start a
                      thread there first.
                    </T>
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={
                  planning ||
                  creating ||
                  !validWorkstreamName(draft.name) ||
                  (!draft.gather.size && !starting.length) ||
                  (starting.length > 0 && (!project || !modelSelection))
                }
                onClick={() => void apply()}
              >
                {creating
                  ? gt`Creating…`
                  : gt`${plural({ count: starting.length }, { "=0": "Create workstream", one: part`Create and start ${{ count: starting.length }} thread`, other: part`Create and start ${{ count: starting.length }} threads` })}`}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={planning || creating}
                onClick={() => {
                  nextPlanRequest();
                  setDraft(null);
                }}
              >
                <T>Discard</T>
              </Button>
              {draft.state === "failed" ? (
                <span role="alert" className="text-xs text-destructive">
                  <T>Some of this did not go through. Create again to finish the rest.</T>
                  {draft.refusal ? ` ${draft.refusal}` : null}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
