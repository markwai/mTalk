import { Link } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";
import { LayersIcon } from "lucide-react";
import { ProjectMonogram } from "../../components/ProjectMonogram";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { deriveProjectIdentity } from "../../projectIdentity";

// A circle, so a workstream never reads as the project tile beside it.
function WorkstreamIcon({ name, className }: { name: string; className?: string }) {
  const identity = deriveProjectIdentity(name);
  return (
    <ProjectMonogram round text={identity.monogram} color={identity.color} className={className} />
  );
}

/** Icon only, named on hover; links to the workstream. */
export function WorkstreamRowLabel({ name }: { name: string }) {
  const gt = useGT();
  const label = gt`Workstream: ${{ name }}`;
  return (
    <SharedTooltipTrigger
      render={
        <Link
          to="/workstreams/$workstream"
          params={{ workstream: name }}
          aria-label={label}
          className="inline-flex shrink-0 items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={(e) => e.stopPropagation()}
        />
      }
      side="top"
      label={label}
    >
      <WorkstreamIcon name={name} className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

/** The thread hover card's line; says None so a thread outside any workstream is plain to see. */
export function WorkstreamHoverLine({ name }: { name: string | null }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      {name !== null ? (
        <WorkstreamIcon name={name} className="size-3" />
      ) : (
        <LayersIcon aria-hidden className="size-3 shrink-0 stroke-muted-foreground" />
      )}
      <div className="min-w-0 truncate text-foreground/75">
        {name !== null ? (
          <T>
            Workstream: <Var>{name}</Var>
          </T>
        ) : (
          <T>Workstream: None</T>
        )}
      </div>
    </div>
  );
}
