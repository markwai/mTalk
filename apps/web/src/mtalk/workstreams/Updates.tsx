import { dictionary } from "./dictionary";
import { useState } from "react";
import { T, useGT } from "gt-react";
import type { WorkstreamThread, WorkstreamDigest } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { Button } from "../../components/ui/button";
import { useWorkstreamDrafts } from "./actionState";
import { WorkstreamReturnLine } from "./ReturnLine";

export function WorkstreamUpdates({
  name,
  threads,
  digests,
  carded,
}: {
  carded: ReadonlySet<string>;
  name: string;
  threads: readonly WorkstreamThread[];
  digests: readonly WorkstreamDigest[];
}) {
  const gt = useGT();
  const dismissedKeys = useWorkstreamDrafts((s) => s.dismissedUpdates[name]);
  const dismissed = new Set(dismissedKeys ?? []);
  const [all, setAll] = useState(false);
  const key = (t: WorkstreamThread) => `${threadKey(t)}:${t.updatedAt}`;
  const returns = threads.filter(
    (t) =>
      !carded.has(threadKey(t)) &&
      !t.working &&
      !t.waiting &&
      !t.settledAt &&
      (t.finished || t.failed) &&
      !dismissed.has(key(t)),
  );
  if (!returns.length) return null;
  return (
    <details className="my-2 rounded border" open>
      <summary className="cursor-pointer p-2 text-sm">
        <T>Updates</T>
      </summary>
      {(all ? returns : returns.slice(0, 3)).map((t) => (
        <div key={key(t)}>
          <WorkstreamReturnLine
            thread={t}
            lastAssistant={digests.find((d) => threadKey(d) === threadKey(t))?.lastAssistant ?? ""}
            actions={
              <Button
                size="sm"
                variant="ghost"
                aria-label={gt`Dismiss update`}
                onClick={() =>
                  useWorkstreamDrafts.setState((s) => ({
                    dismissedUpdates: dictionary<readonly string[]>(s.dismissedUpdates, {
                      [name]: [...dismissed, key(t)].slice(-300),
                    }),
                  }))
                }
              >
                <T>Dismiss</T>
              </Button>
            }
          />
        </div>
      ))}
      {!all && returns.length > 3 ? (
        <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
          <T>Show all</T>
        </Button>
      ) : null}
    </details>
  );
}
