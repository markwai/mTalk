import { useAtomValue } from "@effect/atom-react";
import {
  canConfirmMtalkPendingChange,
  canUndoMtalkConfigChange,
  findMtalkAppProject,
  formatMtalkConfigFullValue,
  isMtalkConfigDiffTruncated,
  mtalkConfigActorKind,
  mtalkConfigCommandError,
  mtalkConfigDiffTarget,
  mtalkConfigUndoNeedsReview,
  summarizeMtalkConfigValue,
  type MtalkConfigActorKind,
} from "@t3tools/client-runtime/mtalk/app";
import type {
  EnvironmentId,
  MtalkConfigChange,
  MtalkConfigDiff,
  MtalkPendingChange,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, RefreshCwIcon, Undo2Icon } from "lucide-react";
import { useState } from "react";

import { RelativeTime } from "../../components/RelativeTime";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Spinner } from "../../components/ui/spinner";
import { toastManager } from "../../components/ui/toast";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { mtalkAppEnvironment } from "./state";

const PAGE_SIZE = 20;

type Review =
  | { readonly kind: "approve"; readonly pending: MtalkPendingChange }
  | { readonly kind: "undo"; readonly change: MtalkConfigChange }
  | { readonly kind: "inspect"; readonly diff: MtalkConfigDiff };

function DiffSummary({ diff }: { diff: MtalkConfigDiff }) {
  const gt = useGT();
  const before = summarizeMtalkConfigValue(diff.before, diff.beforeExists) ?? gt`unset`;
  const after = summarizeMtalkConfigValue(diff.after, diff.afterExists) ?? gt`unset`;
  return (
    <span className="break-all font-mono">
      {before} → {after}
    </span>
  );
}

function ActorLabel({ kind }: { kind: MtalkConfigActorKind }) {
  switch (kind) {
    case "settings":
      return <T>Settings</T>;
    case "cli":
      return <T>mtalk CLI</T>;
    case "thread":
      return <T>Agent thread</T>;
    case "agent":
      return <T>Agent</T>;
  }
}

function FullValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted/40 p-2 font-mono text-xs">
        {value}
      </pre>
    </div>
  );
}

/** The whole redacted before and after, so Approve and Undo never act on a value cut short. */
function ReviewDialog(props: {
  review: Review | null;
  onClose: () => void;
  onConfirm: (review: Review) => void;
}) {
  const gt = useGT();
  const review = props.review;
  const diff =
    review === null
      ? null
      : review.kind === "approve"
        ? review.pending.diff
        : review.kind === "undo"
          ? review.change.diff
          : review.diff;
  const unset = gt`unset`;
  const before = diff ? (formatMtalkConfigFullValue(diff.before, diff.beforeExists) ?? unset) : "";
  const after = diff ? (formatMtalkConfigFullValue(diff.after, diff.afterExists) ?? unset) : "";
  return (
    <Dialog open={review !== null} onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {review?.kind === "approve"
              ? gt`Approve this change?`
              : review?.kind === "undo"
                ? gt`Undo this change?`
                : gt`Change details`}
          </DialogTitle>
          <DialogDescription>
            {diff ? <code className="text-xs">{mtalkConfigDiffTarget(diff)}</code> : null}
          </DialogDescription>
          {review !== null && review.kind !== "inspect" ? (
            <p className="text-sm text-warning-foreground">
              <T>
                This change can run code on this machine. Read the full values before you continue.
              </T>
            </p>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          {review?.kind === "undo" ? (
            <>
              <FullValue label={gt`Now`} value={after} />
              <FullValue label={gt`After undo`} value={before} />
            </>
          ) : (
            <>
              <FullValue label={gt`Before`} value={before} />
              <FullValue label={gt`After`} value={after} />
            </>
          )}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            {review?.kind === "inspect" ? <T>Close</T> : <T>Cancel</T>}
          </DialogClose>
          {review !== null && review.kind !== "inspect" ? (
            <Button onClick={() => props.onConfirm(review)}>
              {review.kind === "approve" ? (
                <T>Approve</T>
              ) : (
                gt({ context: "verb, reverts a settings change" })`Undo`
              )}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Settings → General: what agent threads, the CLI and Settings changed, with Undo (A2, A9). */
export function MtalkRecentChanges({
  environmentId,
  machineLabel = null,
}: {
  environmentId: EnvironmentId;
  /** Shown when several machines are connected, so Undo and Approve name their target. */
  machineLabel?: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const supported = findMtalkAppProject(useProjects(), environmentId) !== null;
  const query = useEnvironmentQuery(
    supported ? mtalkAppEnvironment.changes({ environmentId, input: {} }) : null,
    m,
  );
  const canUndo = useAtomValue(mtalkAppEnvironment.revert.permissionAtom(environmentId));
  const canApprove = useAtomValue(mtalkAppEnvironment.confirm.permissionAtom(environmentId));
  const revert = useAtomCommand(mtalkAppEnvironment.revert, { reportFailure: false });
  const confirm = useAtomCommand(mtalkAppEnvironment.confirm, { reportFailure: false });
  const [busy, setBusy] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [visible, setVisible] = useState(PAGE_SIZE);
  if (!supported) return null;

  const report = (title: string, message: string | null) => {
    if (message === null) return;
    toastManager.add({
      type: "error",
      title,
      ...(message ? { description: message } : {}),
    });
  };
  // The command settles once the list has refetched, so the row stays busy until it updates.
  const undo = async (changeId: string) => {
    setBusy(changeId);
    const result = await revert({ environmentId, input: { changeId } });
    setBusy(null);
    report(gt`Could not undo the change`, mtalkConfigCommandError(result));
  };
  const approve = async (pendingId: string, confirmationToken: string) => {
    setBusy(pendingId);
    const result = await confirm({ environmentId, input: { pendingId, confirmationToken } });
    setBusy(null);
    report(gt`Could not apply the change`, mtalkConfigCommandError(result));
  };
  const runReview = (entry: Review) => {
    setReview(null);
    if (entry.kind === "approve" && canConfirmMtalkPendingChange(entry.pending)) {
      void approve(entry.pending.pendingId, entry.pending.confirmationToken);
    } else if (entry.kind === "undo") {
      void undo(entry.change.changeId);
    }
  };

  const pending = query.data?.pending ?? [];
  const allChanges = query.data?.changes ?? [];
  const changes = allChanges.slice(0, visible);
  const inspect = (diff: MtalkConfigDiff) =>
    isMtalkConfigDiffTruncated(diff) ? (
      <Button size="xs" variant="link" onClick={() => setReview({ kind: "inspect", diff })}>
        <T>Show full values</T>
      </Button>
    ) : null;
  return (
    <SettingsSection
      title={machineLabel === null ? gt`Recent changes` : gt`Recent changes on ${{ machineLabel }}`}
      headerAction={
        <Button
          size="xs"
          variant="ghost"
          disabled={query.isPending}
          aria-label={gt`Refresh recent changes`}
          onClick={query.refresh}
        >
          <RefreshCwIcon />
          {gt`Refresh`}
        </Button>
      }
    >
      {query.error ? (
        <p className="px-3 py-2.5 text-xs text-destructive-foreground sm:px-4">{query.error}</p>
      ) : null}
      {pending.map((entry) => (
        <SettingsRow
          key={entry.pendingId}
          title={<code className="text-xs">{mtalkConfigDiffTarget(entry.diff)}</code>}
          status={
            <Badge variant="warning" size="sm">
              <T>Waiting for approval</T>
            </Badge>
          }
          description={
            <>
              <DiffSummary diff={entry.diff} />
              <span className="block">
                <ActorLabel kind={mtalkConfigActorKind(entry.actor)} />
              </span>
              {inspect(entry.diff)}
            </>
          }
          control={
            canConfirmMtalkPendingChange(entry) ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canApprove || busy !== null}
                onClick={() => setReview({ kind: "approve", pending: entry })}
              >
                {busy === entry.pendingId ? <Spinner /> : <CheckIcon />}
                <T>Approve</T>
              </Button>
            ) : null
          }
        />
      ))}
      {changes.map((change) => (
        <SettingsRow
          key={change.changeId}
          title={<code className="text-xs">{mtalkConfigDiffTarget(change.diff)}</code>}
          status={
            change.revertedAt !== null ? (
              <Badge variant="secondary" size="sm">
                <T>Undone</T>
              </Badge>
            ) : null
          }
          description={
            <>
              <DiffSummary diff={change.diff} />
              <span className="block">
                <ActorLabel kind={mtalkConfigActorKind(change.actor)} /> ·{" "}
                <RelativeTime timestamp={change.appliedAt} />
              </span>
              {inspect(change.diff)}
            </>
          }
          control={
            canUndoMtalkConfigChange(change) ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canUndo || busy !== null}
                onClick={() =>
                  mtalkConfigUndoNeedsReview(change)
                    ? setReview({ kind: "undo", change })
                    : void undo(change.changeId)
                }
              >
                {busy === change.changeId ? <Spinner /> : <Undo2Icon />}
                {gt({ context: "verb, reverts a settings change" })`Undo`}
              </Button>
            ) : null
          }
        />
      ))}
      {allChanges.length > changes.length ? (
        <div className="px-3 py-2 sm:px-4">
          <Button size="sm" variant="ghost" onClick={() => setVisible(visible + PAGE_SIZE)}>
            {gt`Show more`}
          </Button>
        </div>
      ) : null}
      {query.isSuccess && pending.length === 0 && allChanges.length === 0 ? (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          <T>Changes made by a Settings chat or the mtalk CLI show here for 30 days, with Undo.</T>
        </p>
      ) : null}
      <ReviewDialog review={review} onClose={() => setReview(null)} onConfirm={runReview} />
    </SettingsSection>
  );
}
