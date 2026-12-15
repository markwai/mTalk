import { useEffect, useState } from "react";
import { T } from "gt-react";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { clearWorkstreamDraftAssignment, useWorkstreamDrafts } from "./actionState";
import { useWorkstreamMoves } from "./operations";
import { Button } from "../../components/ui/button";
function Assignment({ id }: { id: string }) {
  const draftId = DraftId.make(id);
  const assignment = useWorkstreamDrafts((s) => s.assignments[id]);
  const draft = useComposerDraftStore((s) => s.getDraftSession(draftId));
  const promoted = useComposerDraftStore((s) => s.getPromotedDraftRedirect(draftId));
  const move = useWorkstreamMoves();
  const [failedAttempt, setFailedAttempt] = useState<number | null>(null);
  const [retry, setRetry] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- apply the owner's draft assignment only after the existing draft store reports promotion
  useEffect(() => {
    if (!assignment || useWorkstreamDrafts.getState().assignments[id] !== assignment) return;
    if (draft) return;
    if (!promoted) {
      clearWorkstreamDraftAssignment(id);
      return;
    }
    let cancelled = false;
    void move([{ ...promoted, tags: [] }], assignment.name).then((failures) => {
      if (cancelled || useWorkstreamDrafts.getState().assignments[id] !== assignment) return;
      if (failures.length) setFailedAttempt(retry);
      else clearWorkstreamDraftAssignment(id);
    });
    return () => {
      cancelled = true;
    };
  }, [id, assignment, draft, promoted, move, retry]);
  return failedAttempt === retry ? (
    <div className="space-y-2 p-2 text-xs text-destructive" role="alert">
      <p>
        <T>The thread opened, but adding it to the workstream failed.</T>
      </p>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          setRetry((n) => n + 1);
        }}
      >
        <T>Retry</T>
      </Button>
    </div>
  ) : null;
}
export function PendingDraftTags() {
  const assignments = useWorkstreamDrafts((s) => s.assignments);
  return (
    <>
      {Object.keys(assignments).map((id) => (
        <Assignment key={id} id={id} />
      ))}
    </>
  );
}
