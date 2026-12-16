import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import {
  clientHostEnvironmentAtom,
  showClientHostHereBadgeAtom,
} from "~/state/clientHostEnvironment";
import { Badge } from "./ui/badge";

function useShowEnvironmentHereBadge(
  environmentId: EnvironmentId | null | undefined,
  alwaysShowWhenSingle = false,
): boolean {
  const id = environmentId ?? null;
  return useAtomValue(
    alwaysShowWhenSingle ? clientHostEnvironmentAtom(id) : showClientHostHereBadgeAtom(id),
  );
}

function useEnvironmentHereText(): string {
  const gt = useGT();
  return gt({ context: "short badge on the machine running this app" })`Here`;
}

export function useEnvironmentTooltipLabel(
  environmentId: EnvironmentId | null | undefined,
  label: string,
  alwaysShowWhenSingle = false,
): string {
  const here = useEnvironmentHereText();
  const showHere = useShowEnvironmentHereBadge(environmentId, alwaysShowWhenSingle);
  if (!showHere) return label;
  return `${label} · ${here}`;
}

export function EnvironmentHereBadge({
  environmentId,
  alwaysShowWhenSingle = false,
  className,
}: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly alwaysShowWhenSingle?: boolean;
  readonly className?: string;
}) {
  const here = useEnvironmentHereText();
  const showHere = useShowEnvironmentHereBadge(environmentId, alwaysShowWhenSingle);
  if (!showHere) return null;
  const badge = (
    <Badge variant="secondary" size="sm">
      {here}
    </Badge>
  );
  if (!className) return badge;
  return <span className={cn("inline-flex shrink-0 items-center", className)}>{badge}</span>;
}

export function EnvironmentName({
  environmentId,
  label,
  alwaysShowWhenSingle = false,
  className,
  labelClassName,
}: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly label: string;
  readonly alwaysShowWhenSingle?: boolean;
  readonly className?: string;
  readonly labelClassName?: string;
}) {
  return (
    <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5", className)}>
      <span className={cn("min-w-0 truncate", labelClassName)} dir={textDirection(label)}>
        {label}
      </span>
      <EnvironmentHereBadge
        environmentId={environmentId}
        alwaysShowWhenSingle={alwaysShowWhenSingle}
      />
    </span>
  );
}
