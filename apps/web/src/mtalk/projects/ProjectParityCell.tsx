import { useAtomValue } from "@effect/atom-react";
import { type ProjectParityState } from "@t3tools/client-runtime/mtalk/projectParity";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, PlusIcon } from "lucide-react";
import { openAddProjectToMachine } from "../../components/AddProjectToMachineDialog";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { dismissProjectFileCopy, useProjectFileCopy } from "../../lib/addProjectToMachine";
import { useRemoveClonedProject } from "../../hooks/useRemoveClonedProject";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";

export function ProjectParityCell({
  state,
  group,
  machine,
  machines,
  detailed = false,
}: {
  state: ProjectParityState;
  group: SidebarProjectSnapshot;
  machine: EnvironmentPresentation;
  machines: readonly EnvironmentPresentation[];
  detailed?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const clone = "clone" in state ? (state.clone?.snapshot ?? null) : null;
  const ref = clone ? scopeProjectRef(machine.environmentId, clone.projectId) : null;
  const copy = useProjectFileCopy(ref);
  const canCancel = useAtomValue(
    sourceControlEnvironment.cancelProjectClone.permissionAtom(machine.environmentId),
  );
  const canRetry = useAtomValue(
    sourceControlEnvironment.retryProjectClone.permissionAtom(machine.environmentId),
  );
  const canRemove = useEnvironmentScope(machine.environmentId, AuthOrchestrationOperateScope);
  const cancel = useAtomCommand(sourceControlEnvironment.cancelProjectClone);
  const retry = useAtomCommand(sourceControlEnvironment.retryProjectClone);
  const remove = useRemoveClonedProject();
  const source =
    machines.flatMap((candidate) =>
      group.memberProjects.filter(
        (project) =>
          project.environmentId === candidate.environmentId &&
          project.repositoryIdentity &&
          candidate.connection.phase === "connected",
      ),
    )[0] ??
    group.memberProjects.find((project) => project.repositoryIdentity) ??
    group.memberProjects[0];
  const add = (environmentId: EnvironmentId) => {
    if (!source) return;
    openAddProjectToMachine({
      projectRef: scopeProjectRef(source.environmentId, source.id),
      targetEnvironmentId: environmentId,
      stayOnCurrentPage: true,
    });
  };
  if (state.kind === "scratch") return null;
  if (state.kind === "cloning" || state.kind === "failed") {
    const snapshot = state.clone.snapshot;
    const running = state.kind === "cloning";
    return (
      <div className="flex min-w-0 flex-col items-start gap-1 text-xs">
        <span>
          {running
            ? snapshot.percent === null
              ? gt`Cloning…`
              : gt`Cloning ${{ percent: snapshot.percent }}%`
            : gt`Failed`}
        </span>
        {snapshot.stalled && running ? (
          <span className="text-muted-foreground">
            <T>No progress for a while</T>
          </span>
        ) : null}
        {detailed && snapshot.error ? (
          <>
            <p className="break-words text-destructive-foreground">{snapshot.error}</p>
            {/authentication|permission denied|publickey|could not read.*(?:username|password)|terminal prompts disabled|repository not found/i.test(
              snapshot.error,
            ) ? (
              <p className="text-muted-foreground">{gt`Sign in under Settings → Source control on ${{ machine: machine.label }}, or use SSH, then Retry.`}</p>
            ) : null}
          </>
        ) : null}
        <div className="flex flex-wrap gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={running ? !canCancel : !canRetry}
            aria-label={
              running
                ? gt`Cancel adding ${{ project: group.displayName }} to ${{ machine: machine.label }}`
                : gt`Retry adding ${{ project: group.displayName }} to ${{ machine: machine.label }}`
            }
            onClick={() =>
              void (running ? cancel : retry)({
                environmentId: machine.environmentId,
                input: { projectId: snapshot.projectId },
              })
            }
          >
            {running ? gt`Cancel` : gt({ context: "verb, retries the clone" })`Retry`}
          </Button>
          {!running && detailed ? (
            <>
              <Button
                size="xs"
                variant="ghost"
                disabled={!canRetry || !canRemove || !source?.repositoryIdentity}
                onClick={() => add(machine.environmentId)}
              >
                <T>Choose another folder…</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={!canRemove}
                onClick={() =>
                  void remove(scopeProjectRef(machine.environmentId, snapshot.projectId))
                }
              >
                <T>Remove project</T>
              </Button>
            </>
          ) : null}
        </div>
      </div>
    );
  }
  if (copy?.phase === "copying")
    return (
      <span className="text-xs text-muted-foreground">
        <T>Copying files…</T>
      </span>
    );
  if (copy?.phase === "failed" && ref)
    return (
      <div className="space-y-1 text-xs text-destructive-foreground">
        <p>{messages(copy.title)}</p>
        {detailed ? copy.failures.map((failure) => <p key={failure}>{failure}</p>) : null}
        <Button size="xs" variant="ghost" onClick={() => dismissProjectFileCopy(ref)}>
          <T>Dismiss</T>
        </Button>
      </div>
    );
  if (state.kind === "copying")
    return (
      <span className="text-xs text-muted-foreground">
        <T>Copying files…</T>
      </span>
    );
  const paths =
    "projects" in state ? state.projects.map((project) => project.workspaceRoot).join("\n") : "";
  const label =
    state.kind === "unknown"
      ? gt`Checking ${{ machine: machine.label }}…`
      : state.kind === "offline"
        ? state.projects.length > 0
          ? gt`Present · offline, last known`
          : gt`Missing · offline, last known`
        : state.kind === "present"
          ? gt`Present on ${{ machine: machine.label }}`
          : state.reason === "no-remote"
            ? gt`No Git remote`
            : state.reason === "repository-there"
              ? gt`Repository is there`
              : state.reason === "not-allowed"
                ? gt`Can't add from this device`
                : state.reason === "too-old"
                  ? gt`Update mTalk on ${{ machine: machine.label }}`
                  : gt`Not on this machine`;
  const help =
    state.kind !== "missing"
      ? paths || label
      : state.reason === "no-remote"
        ? gt`Publish the repository or add the folder by hand on the other machine.`
        : state.reason === "repository-there"
          ? gt`Add project on that machine and pick the subfolder.`
          : state.reason === "not-allowed"
            ? gt`Change this device's access under Settings → Sharing & access on that machine.`
            : label;
  if (state.kind === "missing" && state.reason === "can-add")
    return (
      <Button
        size="xs"
        variant="outline"
        aria-label={
          detailed
            ? undefined
            : gt`Add ${{ project: group.displayName }} to ${{ machine: machine.label }}`
        }
        onClick={() => add(machine.environmentId)}
      >
        <PlusIcon />
        {detailed ? gt`Add to this machine…` : gt({ context: "verb, clones a project" })`Add`}
      </Button>
    );
  const content = (
    <>
      {state.kind === "present" || (state.kind === "offline" && state.projects.length > 0) ? (
        <>
          <CheckIcon aria-hidden className="size-4 shrink-0" />
          <span className={detailed ? "" : "sr-only"}>{label}</span>
          {state.projects.length > 1 ? state.projects.length : null}
        </>
      ) : state.kind === "unknown" ? (
        <span aria-label={label}>?</span>
      ) : (
        <span className="break-words">{state.kind === "offline" ? gt`Missing` : label}</span>
      )}
    </>
  );
  if (detailed)
    return (
      <div className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">{content}</span>
        {help !== label ? <span className="break-words">{help}</span> : null}
      </div>
    );
  return (
    <SharedTooltipTrigger
      render={
        <span
          className={
            state.kind === "offline"
              ? "inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground/60"
              : "inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
          }
        />
      }
      label={help === label ? label : `${label}\n${help}`}
    >
      {content}
    </SharedTooltipTrigger>
  );
}
