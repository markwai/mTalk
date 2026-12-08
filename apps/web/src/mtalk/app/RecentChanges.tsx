import { useAtomValue } from "@effect/atom-react";
import {
  canConfirmMtalkPendingChange,
  canUndoMtalkConfigChange,
  findMtalkAppProject,
  mtalkConfigActorKind,
  mtalkConfigCommandError,
  mtalkConfigDiffTarget,
  summarizeMtalkConfigValue,
  type MtalkConfigActorKind,
} from "@t3tools/client-runtime/mtalk/app";
import type { EnvironmentId, MtalkConfigDiff } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, Undo2Icon } from "lucide-react";
import { useState } from "react";

import { RelativeTime } from "../../components/RelativeTime";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { toastManager } from "../../components/ui/toast";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { mtalkAppEnvironment } from "./state";

const VISIBLE_CHANGES = 20;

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
    case "chat":
      return <T>Settings chat</T>;
    case "agent":
      return <T>Agent</T>;
  }
}

/** Settings → General: what the Settings chat, the CLI and Settings changed, with Undo (A2, A9). */
export function MtalkRecentChanges({ environmentId }: { environmentId: EnvironmentId }) {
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
  if (!supported) return null;

  const report = (title: string, message: string | null) => {
    if (message === null) return;
    toastManager.add({
      type: "error",
      title,
      ...(message ? { description: message } : {}),
    });
  };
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

  const pending = query.data?.pending ?? [];
  const changes = (query.data?.changes ?? []).slice(0, VISIBLE_CHANGES);
  return (
    <SettingsSection title={gt`Recent changes`}>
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
            </>
          }
          control={
            canConfirmMtalkPendingChange(entry) ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canApprove || busy !== null}
                onClick={() => void approve(entry.pendingId, entry.confirmationToken)}
              >
                <CheckIcon />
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
            </>
          }
          control={
            canUndoMtalkConfigChange(change) ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canUndo || busy !== null}
                onClick={() => void undo(change.changeId)}
              >
                <Undo2Icon />
                {gt({ context: "verb, reverts a settings change" })`Undo`}
              </Button>
            ) : null
          }
        />
      ))}
      {query.isSuccess && pending.length === 0 && changes.length === 0 ? (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          <T>Changes made by a Settings chat or the mtalk CLI show here for 30 days, with Undo.</T>
        </p>
      ) : null}
    </SettingsSection>
  );
}
