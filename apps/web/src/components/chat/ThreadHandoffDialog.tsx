import { useAtomValue } from "@effect/atom-react";
import { defaultHandoffTarget } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEnvironmentMachines } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { threadHandoffDialog, threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { EnvironmentName } from "../EnvironmentName";
import { MachineLoadPill } from "../../mtalk/machines/MachineLoadIndicator";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { useHandoffProject } from "./useHandoffProject";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function ThreadHandoffDialogHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  const close = () => threadHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ThreadHandoffDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

function ThreadHandoffDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const machines = useEnvironmentMachines();
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const options = targets.data?.options ?? [];
  const transferKind = targets.data?.transferKind;
  const chosen = defaultHandoffTarget(options, picked);
  const needsProject = chosen?.projectSelectionRequired === true && chosen.autoClone === undefined;
  const project = useHandoffProject(
    threadRef,
    chosen?.environmentId,
    needsProject,
    false,
    chosen?.projectChoices,
    {
      conversationOnly: chosen?.conversationOnly === true,
      scratchChoiceAvailable: chosen?.scratchChoiceAvailable === true,
    },
  );
  const isScratchMove = transferKind === "scratch" || chosen?.targetScratch === true;
  const isConversationOnly =
    chosen?.conversationOnly === true ||
    transferKind === "non_git" ||
    transferKind === "unborn_git";
  const isAutoClone = chosen?.autoClone !== undefined;
  const scratchNotice = chosen?.scratchNotice ?? targets.data?.scratchNotice;

  // The move outlasts the dialog: the thread's own notice shows how it goes.
  const move = (projectId?: ProjectId, scratch = false) => {
    if (chosen === undefined) return;
    onClose();
    void start({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        environmentId: chosen.environmentId,
        ...(projectId === undefined ? {} : { projectId }),
        ...(scratch || chosen.targetScratch === true ? { scratch: true } : {}),
        ...(chosen.conversationOnly === true ? { conversationOnly: true } : {}),
        ...(projectId === undefined && !scratch && chosen.autoClone !== undefined
          ? { autoClone: true }
          : {}),
      },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not move the thread to ${{ machine: chosen.label }}`,
          ...(error instanceof Error ? { description: error.message } : {}),
        }),
      );
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Continue on another machine</T>
          </DialogTitle>
          <DialogDescription>
            {isConversationOnly ? (
              <T>
                Only the conversation moves. Files in this folder stay on this machine. This copy
                becomes read-only.
              </T>
            ) : isScratchMove ? (
              <T>
                The thread moves with its conversation and scratch files. This copy becomes
                read-only.
              </T>
            ) : (
              <T>
                The thread moves with its conversation and its code, including commits you have not
                pushed and uncommitted changes. This copy becomes read-only.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {targets.data === null && targets.error === null ? (
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" />
              <T>Asking linked machines…</T>
            </p>
          ) : targets.data === null ? (
            <p role="alert" className="text-destructive text-sm">
              {targets.error}
            </p>
          ) : options.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {gt`This machine has no linked machines.`}{" "}
              <Link
                to="/settings/connections"
                className="underline"
                onClick={() => {
                  if (view !== window) void window.desktopBridge?.revealWindow();
                  onClose();
                }}
              >
                {gt`Link one in Settings`}
              </Link>
            </p>
          ) : (
            <RadioGroup
              aria-label={gt`Machine to continue on`}
              value={chosen?.environmentId ?? ""}
              onValueChange={(value) => setPicked(value as EnvironmentId)}
            >
              {options.map((option) => (
                <label
                  key={option.environmentId}
                  className="flex items-start gap-2.5 text-sm has-data-disabled:text-muted-foreground"
                >
                  <Radio
                    className="mt-0.5"
                    value={option.environmentId}
                    disabled={option.reason !== null && !option.projectSelectionRequired}
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5 font-medium">
                      <EnvironmentMachineIcon
                        kind={machines.get(option.environmentId) ?? "server"}
                        className="size-3.5 shrink-0"
                      />
                      <EnvironmentName
                        environmentId={option.environmentId}
                        label={option.label}
                        className="flex-1"
                      />
                      <MachineLoadPill environmentId={option.environmentId} />
                    </span>
                    {option.reason !== null ? (
                      <span className="text-muted-foreground text-xs">{option.reason}</span>
                    ) : option.autoClone !== undefined ? (
                      <span className="text-muted-foreground text-xs">
                        {option.autoClone.restoredArchived === true
                          ? gt`Restores archived project`
                          : gt`Clones to ${{ path: option.autoClone.displayPath }}`}
                      </span>
                    ) : null}
                  </span>
                </label>
              ))}
            </RadioGroup>
          )}
          {scratchNotice === undefined ? null : (
            <p className="text-muted-foreground text-xs">{scratchNotice}</p>
          )}
          {project.picker}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            onClick={() => {
              if (project.clone) project.clone((projectId) => move(projectId, false));
              else move(project.projectId, project.scratch);
            }}
            disabled={
              chosen === undefined ||
              (needsProject && !project.projectId && !project.scratch && !project.clone)
            }
          >
            {project.clone
              ? gt`Add project and move`
              : chosen === undefined
                ? gt`Move thread`
                : isConversationOnly
                  ? gt`Move conversation to ${{ machine: chosen.label }}`
                  : isAutoClone
                    ? chosen.autoClone?.restoredArchived === true
                      ? gt`Restore and move to ${{ machine: chosen.label }}`
                      : gt`Clone and move to ${{ machine: chosen.label }}`
                    : gt`Move to ${{ machine: chosen.label }}`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
