import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install `mtalk`, then run `command`.
 */
export function InstallT3Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">macOS</p>
      <CommandBlock command="curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/install-mac-release.sh | sh" />
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have <code className="font-mono">mtalk</code>. If{" "}
          <code className="font-mono">mtalk</code> is not found after installing, add{" "}
          <code className="font-mono">~/.local/bin</code> to your PATH.
        </T>
      </p>
    </div>
  );
}
