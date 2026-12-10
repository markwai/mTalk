import { T, part, plural, useGT } from "gt-react";
import { useState } from "react";
import {
  AuthOrchestrationOperateScope,
  WORKSTREAM_SUGGESTION_THREAD_LIMIT,
  type WorkstreamBuildPlan,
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
import { snapshotMember } from "./model";
import { useWorkstreamMoves } from "./operations";
import { commands, useWorkstreamState } from "./state";

type Draft = {
  readonly plan: WorkstreamBuildPlan;
  readonly name: string;
  /** What the owner left ticked: thread keys to gather and indexes of threads to start. */
  readonly gather: ReadonlySet<string>;
  readonly start: ReadonlySet<number>;
  /** One id per new thread, so trying again never starts the same thread twice. */
  readonly sendIds: readonly string[];
};

const toggled = <A,>(set: ReadonlySet<A>, value: A, on: boolean) => {
  const next = new Set(set);
  if (on) next.add(value);
  else next.delete(value);
  return next;
};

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
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<"plan" | "apply" | null>(null);
  const [projectKey, setProjectKey] = useState("");
  const organizer = data.organizer;
  if (!organizer || !permitted.has(organizer) || data.organizerStatus?.state !== "ready")
    return null;
  const available = projects.filter(
    (p) => ids.includes(p.environmentId) && permitted.has(p.environmentId) && !p.isScratch,
  );
  const keyOf = (p: (typeof available)[number]) => `${p.environmentId}:${p.id}`;
  const project = available.find((p) => keyOf(p) === projectKey);
  const shellOf = (t: { environmentId: string; threadId: string }) =>
    data.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId);
  const machineLabel = (environmentId: (typeof ids)[number]) =>
    data.environments.presentationById.get(environmentId)?.entry.target.label ??
    gt`Unknown machine`;
  const ask = async () => {
    setBusy(true);
    setProblem(null);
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
            goal: data.briefs[w.name]?.goal ?? data.goals[w.name] ?? "",
          })),
      },
    });
    setBusy(false);
    const made = result._tag === "Success" ? result.value.plan : null;
    if (!made || (!made.threads.length && !made.start.length)) {
      setProblem("plan");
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
    setProjectKey((current) =>
      available.some((p) => keyOf(p) === current)
        ? current
        : (preferred ?? (available[0] ? keyOf(available[0]) : "")),
    );
    setDraft({
      plan: made,
      name: made.name,
      gather: new Set(made.threads.map(threadKey)),
      start: new Set(made.start.map((_, index) => index)),
      sendIds: made.start.map(() => randomUUID()),
    });
  };
  const starting = draft ? draft.plan.start.filter((_, index) => draft.start.has(index)) : [];
  const apply = async () => {
    if (!draft) return;
    const name = draft.name.trim();
    setBusy(true);
    setProblem(null);
    const gathered = data.threads.filter((t) => draft.gather.has(threadKey(t)));
    let failed = (await move(gathered, name)).length > 0;
    if (!failed && starting.length) {
      // The machine that starts the threads reads the workstream from this snapshot.
      const saved = project
        ? await snapshot({
            environmentId: project.environmentId,
            input: {
              name,
              goal: draft.plan.goal,
              members: gathered.slice(0, 300).map((t) =>
                snapshotMember(t, {
                  digest: data.digests.find((d) => threadKey(d) === threadKey(t)),
                  projectId: shellOf(t)?.projectId ?? null,
                  machine: machineLabel(t.environmentId),
                  reachable: t.environmentId === project.environmentId,
                }),
              ),
            },
          })
        : null;
      failed = saved?._tag !== "Success";
      // A new thread uses the model the owner last used in that project.
      const modelSelection =
        data.shells
          .filter((s) => s.environmentId === project?.environmentId && s.projectId === project.id)
          .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.modelSelection ??
        project?.defaultModelSelection;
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
      }
    }
    setBusy(false);
    if (failed) {
      setProblem("apply");
      return;
    }
    useWorkstreamState.setState((s) => ({
      goals: dictionary<string | null>(s.goals, { [name]: s.goals[name] ?? draft.plan.goal }),
    }));
    setDraft(null);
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
        disabled={busy}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && text.trim() && !busy)
            void ask();
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy || !text.trim()} onClick={() => void ask()}>
          {busy && !draft ? gt`Planning…` : draft ? gt`Plan again` : gt`Plan workstream`}
        </Button>
        {problem === "plan" ? (
          <span role="alert" className="text-xs text-destructive">
            <T>Could not plan this. Try again.</T>
          </span>
        ) : null}
      </div>
      {draft ? (
        <div className="space-y-3 rounded-md border border-dashed p-3">
          {draft.plan.goal ? <p className="text-sm font-medium">{draft.plan.goal}</p> : null}
          <Input
            aria-label={gt`Workstream name`}
            value={draft.name}
            disabled={busy}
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
                      disabled={busy}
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
                    disabled={busy}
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
                  value={projectKey}
                  onValueChange={(value) => {
                    if (value) setProjectKey(value);
                  }}
                >
                  <SelectTrigger aria-label={gt`Machine and project`}>
                    <SelectValue>
                      {project
                        ? `${project.title} · ${machineLabel(project.environmentId)}`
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
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={
                busy ||
                !validWorkstreamName(draft.name) ||
                (!draft.gather.size && !starting.length) ||
                (starting.length > 0 && !project)
              }
              onClick={() => void apply()}
            >
              {busy
                ? gt`Creating…`
                : gt`${plural({ count: starting.length }, { "=0": "Create workstream", one: part`Create and start ${{ count: starting.length }} thread`, other: part`Create and start ${{ count: starting.length }} threads` })}`}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>
              <T>Discard</T>
            </Button>
            {problem === "apply" ? (
              <span role="alert" className="text-xs text-destructive">
                <T>Some of this did not go through. Create again to finish the rest.</T>
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
