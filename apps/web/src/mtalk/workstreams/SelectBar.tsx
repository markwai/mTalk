import { ListChecksIcon } from "lucide-react";
import { useState, useEffect } from "react";
import { T, useGT } from "gt-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Button } from "../../components/ui/button";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useWorkstreams } from "./hooks";
import { useWorkstreamState } from "./state";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { OrganizeDialog } from "./OrganizeDialog";

export function SelectionBar({
  count,
  onMove,
  onDone,
}: {
  count: number;
  onMove: () => void;
  onDone: () => void;
}) {
  const gt = useGT();
  return (
    <div
      role="toolbar"
      aria-label={gt`Thread selection`}
      className="flex flex-wrap items-center gap-2 px-2 py-1 text-xs"
    >
      <span>{gt`${{ count }} selected`}</span>
      <Button variant="ghost" size="sm" disabled={!count} onClick={onMove}>
        <T>Move to workstream…</T>
      </Button>
      <Button variant="ghost" size="sm" onClick={onDone}>
        <T>Done</T>
      </Button>
    </div>
  );
}
export function WorkstreamSelect({ control = false }: { control?: boolean }) {
  const data = useWorkstreams();
  const gt = useGT();
  const keys = useThreadSelectionStore((s) => s.selectedThreadKeys);
  const selecting = useThreadSelectionStore((s) => s.selecting);
  const [moving, setMoving] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape ends the explicit Select keyboard mode, including an empty selection
  useEffect(() => {
    if (control || !data.enabled || !selecting) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !moving) {
        e.preventDefault();
        useThreadSelectionStore.getState().clearSelection();
      }
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [control, data.enabled, selecting, moving]);
  if (!data.enabled) return null;
  const threads = data.threads.filter((t) =>
    keys.has(scopedThreadKey(scopeThreadRef(t.environmentId, t.threadId))),
  );
  if (control)
    return (
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={gt`Select`}
        onClick={() => useThreadSelectionStore.getState().beginSelection()}
      >
        <ListChecksIcon />
      </Button>
    );
  return (
    <>
      {selecting || keys.size ? (
        <SelectionBar
          count={keys.size}
          onMove={() => setMoving(true)}
          onDone={() => useThreadSelectionStore.getState().clearSelection()}
        />
      ) : null}
      {moving ? (
        <OrganizeDialog
          threads={threads}
          close={() => {
            setMoving(false);
            useThreadSelectionStore.getState().clearSelection();
          }}
        />
      ) : null}
    </>
  );
}

export function WorkstreamGatherDialog() {
  const data = useWorkstreams();
  const gather = useWorkstreamState((s) => s.gather);
  return gather ? (
    <OrganizeDialog
      threads={data.threads.filter((t) => gather.some((r) => threadKey(r) === threadKey(t)))}
      close={() => useWorkstreamState.setState({ gather: null })}
    />
  ) : null;
}
