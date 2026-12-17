import {
  type ReviewStatusPart,
  workingDaysSince,
} from "@t3tools/client-runtime/mtalk/pullRequestReviewStatus";
import { part, plural, useGT } from "gt-react";
import { formatRelativeTimeLabel } from "../../timestampFormat";

type Gt = ReturnType<typeof useGT>;

function names(list: readonly string[], gt: Gt) {
  return list.length > 2
    ? gt`${{ first: list.slice(0, 2).join(", ") }} +${{ more: list.length - 2 }}`
    : list.join(", ");
}

export function reviewStatusLabel(parts: readonly ReviewStatusPart[], gt: Gt, now: number) {
  const ago = (at: string) => formatRelativeTimeLabel(at, now);
  const lead = (p: { readonly who: string; readonly more: number }) =>
    p.more ? gt`${{ first: p.who }} +${{ more: p.more }}` : p.who;
  return parts
    .flatMap((p) => {
      switch (p.kind) {
        case "changes":
          return p.at
            ? gt`${{ who: lead(p) }} requested changes ${{ age: ago(p.at) }}`
            : gt`${{ who: lead(p) }} requested changes`;
        case "approved":
          return p.at
            ? gt`Approved by ${{ who: lead(p) }} ${{ age: ago(p.at) }}`
            : gt`Approved by ${{ who: lead(p) }}`;
        case "rereview":
          return gt`Re-review: ${{ who: names(p.who, gt) }}`;
        case "commented":
          return gt`${{ who: names(p.who, gt) }} commented`;
        case "threads":
          return [
            gt`${plural(
              { count: p.count },
              {
                one: part`${{ count: p.count }} thread open`,
                other: part`${{ count: p.count }} threads open`,
              },
            )}`,
            p.lastReplyAt ? gt`last reply ${{ age: ago(p.lastReplyAt) }}` : "",
          ];
        case "waiting-on":
          return gt`waiting on ${{ count: p.count }}`;
        case "not-started":
          return gt`No one has started`;
        case "no-reviewers":
          return gt`No reviewers requested`;
        case "checks-running":
          return gt`Checks running`;
        case "requested":
          return gt`requested ${{ age: ago(p.at) }}`;
        case "checks-passed":
          return gt`checks passed ${{ age: ago(p.at) }}`;
      }
    })
    .filter(Boolean)
    .join(" · ");
}

export function reviewStatusStale(parts: readonly ReviewStatusPart[], now: number) {
  const requested = parts.find((p) => p.kind === "requested");
  return (
    parts[0]?.kind === "not-started" &&
    requested?.kind === "requested" &&
    workingDaysSince(requested.at, now) >= 2
  );
}

export function ReviewStatusLine({
  parts,
  now,
  className = "",
}: {
  parts: readonly ReviewStatusPart[];
  now: number;
  className?: string;
}) {
  const gt = useGT();
  return (
    <span
      className={`${className} ${reviewStatusStale(parts, now) ? "text-warning" : "text-muted-foreground"}`}
    >
      {reviewStatusLabel(parts, gt, now)}
    </span>
  );
}
