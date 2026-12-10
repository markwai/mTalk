import { Link } from "@tanstack/react-router";
import { T, part, plural, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import type { WorkstreamThread } from "@t3tools/contracts";
import { goalMap, threadKey, type GoalNode } from "@t3tools/client-runtime/mtalk/workstreams";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkstreamDrafts } from "./actionState";
import { useWorkstreamWriteAccess } from "./availability";
import { StateDot, WorkstreamTally, threadStateLabel } from "./Chrome";
import { useWorkstreams } from "./hooks";
import { useWorkstreamMoves } from "./operations";
import { OrganizeDialog } from "./OrganizeDialog";
import { ThreadLink } from "./Page";
import { RelativeAge } from "./RelativeAge";
import { commands, useWorkstreamState } from "./state";

// A goal opens when the zoom reaches the level below it.
const opensAt = { workstream: 2, suggested: 2, thread: 3, subagent: 3 } as const;

type RowContext = {
  depth: number;
  toggled: ReadonlyMap<string, boolean>;
  toggle: (key: string, open: boolean) => void;
  machineLabel: (thread: WorkstreamThread) => string;
  nextStep: (name: string) => string | undefined;
};

/** Accept moves the threads as the owner would; either way the grouping is not proposed again. */
function SuggestionActions({
  suggestion,
  threads,
}: {
  suggestion: NonNullable<GoalNode["suggestion"]>;
  threads: readonly WorkstreamThread[];
}) {
  const move = useWorkstreamMoves();
  const resolve = useAtomCommand(commands.suggestions, { reportFailure: false });
  const canWrite = useWorkstreamWriteAccess();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(0);
  const [editing, setEditing] = useState(false);
  const settle = (name?: string) => {
    const state = useWorkstreamState.getState();
    const mine = state.suggestions.find((g) => g.id === suggestion.id);
    useWorkstreamState.setState({
      suggestions: state.suggestions.filter((g) => g.id !== suggestion.id),
    });
    if (!state.organizer) return;
    void resolve({
      environmentId: state.organizer,
      input: {
        resolve: [{ id: suggestion.id, ...(name ? { name } : {}) }],
        covers: "",
        threads: [],
        existing: [],
      },
    }).then((result) => {
      // An answer the organizer did not record is not hidden: the suggestion comes back.
      if (result._tag === "Success")
        useWorkstreamState.setState({
          suggestions: result.value.suggestions,
          suggestionsCovers: result.value.covers,
        });
      else if (mine)
        useWorkstreamState.setState((s) => ({
          suggestions: s.suggestions.some((g) => g.id === mine.id)
            ? s.suggestions
            : [...s.suggestions, mine],
        }));
    });
  };
  if (!canWrite) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5">
      <Button
        size="xs"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setFailed(0);
          void move(threads, suggestion.name)
            .then((missing) => (missing.length ? setFailed(missing.length) : settle()))
            .finally(() => setBusy(false));
        }}
      >
        <T>Accept</T>
      </Button>
      <Button size="xs" variant="outline" disabled={busy} onClick={() => setEditing(true)}>
        <T>Edit</T>
      </Button>
      <Button size="xs" variant="ghost" disabled={busy} onClick={() => settle()}>
        <T>Dismiss</T>
      </Button>
      {failed ? (
        <span role="alert" className="text-xs text-destructive">
          <T>Some threads could not be moved. Their machine may be offline.</T>
        </span>
      ) : null}
      {editing ? (
        <OrganizeDialog
          threads={threads}
          suggested={suggestion.name}
          moved={settle}
          close={() => setEditing(false)}
        />
      ) : null}
    </div>
  );
}

function GoalRow({ node, context }: { node: GoalNode; context: RowContext }) {
  const gt = useGT();
  const open = context.toggled.get(node.key) ?? context.depth >= opensAt[node.level];
  const named = node.goal !== node.label;
  const next = node.workstream ? context.nextStep(node.workstream.name) : undefined;
  const link = node.workstream ? (
    <Link
      to="/workstreams/$workstream"
      params={{ workstream: node.workstream.name }}
      className="hover:underline"
    >
      {node.label}
    </Link>
  ) : node.thread ? (
    <ThreadLink thread={node.thread} />
  ) : node.suggestion ? (
    <span className="font-medium text-foreground">
      {node.suggestion.joins ? gt`Add to ${{ name: node.label }}` : node.label}
    </span>
  ) : null;
  return (
    <li>
      <div className="flex items-start gap-1.5 py-1.5">
        {node.children.length ? (
          <Button
            size="icon-micro"
            variant="ghost"
            aria-expanded={open}
            aria-label={open ? gt`Collapse` : gt`Expand`}
            onClick={() => context.toggle(node.key, !open)}
          >
            <ChevronRightIcon className={open ? "rotate-90" : undefined} />
          </Button>
        ) : (
          <span className="size-5 shrink-0" />
        )}
        <span className="flex h-5 shrink-0 items-center">
          <StateDot tone={node.tone} />
        </span>
        <div className="min-w-0 flex-1">
          <p
            className={`text-sm wrap-anywhere ${node.level === "workstream" || node.suggestion ? "font-medium" : ""}`}
          >
            {named ? node.goal : link}
          </p>
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            {node.suggestion ? (
              <Badge variant="info" size="sm">
                <T>Suggested</T>
              </Badge>
            ) : null}
            {named ? <span className="min-w-0 truncate">{link}</span> : null}
            {node.workstream ? <WorkstreamTally workstream={node.workstream} /> : null}
            {node.suggestion?.source === "project" ? (
              <span>
                <T>Same project</T>
              </span>
            ) : null}
            {node.suggestion ? (
              <span>{gt`${plural({ count: node.children.length }, { one: part`${{ count: node.children.length }} thread`, other: part`${{ count: node.children.length }} threads` })}`}</span>
            ) : null}
            {node.thread ? (
              <span>
                {context.machineLabel(node.thread)} ·{" "}
                {node.level === "subagent" && node.tone === "moving"
                  ? gt`Working`
                  : threadStateLabel(node.thread, gt)}
              </span>
            ) : null}
            {node.finished ? (
              <span>{gt`${plural({ count: node.finished }, { one: part`+${{ count: node.finished }} finished`, other: part`+${{ count: node.finished }} finished` })}`}</span>
            ) : null}
            {next ? <span className="min-w-0 truncate">{gt`Next: ${{ step: next }}`}</span> : null}
          </div>
          {node.suggestion ? (
            <SuggestionActions
              suggestion={node.suggestion}
              threads={node.children.flatMap((child) => (child.thread ? [child.thread] : []))}
            />
          ) : null}
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">
          <RelativeAge time={node.updatedAt} />
        </span>
      </div>
      {open && node.children.length ? (
        <ul className="ml-2.5 border-l pl-2">
          {node.children.map((child) => (
            <GoalRow key={child.key} node={child} context={context} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function GoalMap() {
  const data = useWorkstreams();
  const gt = useGT();
  const depth = useWorkstreamDrafts((s) => s.goalZoom);
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [showAll, setShowAll] = useState(false);
  const [settledOpen, setSettledOpen] = useState(false);
  const subagents = new Map<string, { thread: WorkstreamThread; native: boolean }[]>();
  const runningSubagents = new Set<string>();
  const unnamedRunning = new Map<string, number>();
  // A thread nobody has written in yet states no goal.
  const written = new Set<string>();
  for (const [index, shell] of data.shells.entries()) {
    const thread = data.threads[index];
    if (!thread || shell.archivedAt || shell.deletedAt) continue;
    if (shell.latestUserMessageAt) written.add(threadKey(thread));
    const named = (shell.pendingBackgroundTasks ?? []).flatMap((task) =>
      task.kind === "subagent" && task.childThreadId
        ? [threadKey({ environmentId: shell.environmentId, threadId: task.childThreadId })]
        : [],
    );
    for (const key of named) runningSubagents.add(key);
    const unnamed = (shell.runningSubagentCount ?? 0) - named.length;
    if (unnamed > 0) unnamedRunning.set(threadKey(thread), unnamed);
    const native =
      shell.lineage.relationshipToParent === "subagent" && !!shell.lineage.parentThreadId;
    const parent = native
      ? { environmentId: shell.environmentId, threadId: shell.lineage.parentThreadId! }
      : shell.delegatedFrom;
    if (!parent) continue;
    subagents.set(threadKey(parent), [
      ...(subagents.get(threadKey(parent)) ?? []),
      { thread, native },
    ]);
  }
  const workstreamGoals: Record<string, string | null | undefined> = Object.create(null);
  for (const w of data.workstreams)
    workstreamGoals[w.name] = data.briefs[w.name]?.goal ?? data.goals[w.name];
  const map = goalMap({
    workstreams: data.workstreams,
    ungrouped: data.ungrouped.filter((t) => written.has(threadKey(t))),
    goalLines: new Map([...data.goalLines].map(([key, line]) => [key, line.goal])),
    workstreamGoals,
    subagents,
    runningSubagents,
    unnamedRunning,
    suggestions: data.suggestions,
  });
  const context: RowContext = {
    depth,
    toggled,
    toggle: (key, open) => setToggled((current) => new Map(current).set(key, open)),
    machineLabel: (thread) =>
      data.environments.presentationById.get(thread.environmentId)?.entry.target.label ??
      gt`Unknown machine`,
    nextStep: (name) => data.briefs[name]?.nextStep,
  };
  const zooms = [
    [1, gt`Goals`],
    [2, gt`Threads`],
    [3, gt`Subagents`],
  ] as const;
  const shown = showAll ? map.open : map.open.slice(0, 40);
  return (
    <section className="min-w-0 rounded-lg border bg-card p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 className="flex-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          <T>What you are working on</T>
        </h2>
        <div
          role="group"
          aria-label={gt`Zoom level`}
          className="flex shrink-0 gap-1 rounded-lg bg-secondary p-0.5"
        >
          {zooms.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={depth === value}
              className="rounded-md px-2 py-1 text-xs font-medium aria-pressed:bg-sidebar-row-active"
              onClick={() => {
                useWorkstreamDrafts.setState({ goalZoom: value });
                setToggled(new Map());
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {map.open.length ? (
        <ul className="divide-y">
          {shown.map((node) => (
            <GoalRow key={node.key} node={node} context={context} />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          <T>No open goals.</T>
        </p>
      )}
      {shown.length < map.open.length ? (
        <Button size="sm" variant="ghost" onClick={() => setShowAll(true)}>
          <T>Show more</T>
        </Button>
      ) : null}
      {map.settled.length ? (
        <details open={settledOpen} onToggle={(event) => setSettledOpen(event.currentTarget.open)}>
          <summary className="cursor-pointer py-2 text-xs text-muted-foreground">
            {gt`Settled`} · {map.settled.length}
          </summary>
          {settledOpen ? (
            <ul className="divide-y">
              {map.settled.map((node) => (
                <GoalRow key={node.key} node={node} context={context} />
              ))}
            </ul>
          ) : null}
        </details>
      ) : null}
    </section>
  );
}
