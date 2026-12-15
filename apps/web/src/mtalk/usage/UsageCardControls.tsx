import { useAtomValue } from "@effect/atom-react";
import { usageCardOptions } from "@t3tools/client-runtime/mtalk/usage/card";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import type { UsageCardSettings } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { PinIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usageAccountOrderAtom } from "./state";

export function UsageCardControls() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button size="xs" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
        <T>Thread cards</T>
      </Button>
      {open ? <CardOptions /> : null}
    </div>
  );
}

function CardOptions() {
  const m = useMessages();
  const gt = useGT();
  const { card, canEditCard, environmentId } = useAtomValue(usageAccountOrderAtom);
  const environments = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!canEditCard || !environmentId)
    return (
      <p className="py-2 text-xs text-muted-foreground">
        <T>Connect to an updated Mac with settings access to edit cards.</T>
      </p>
    );
  const save = async (next: UsageCardSettings) => {
    setSaving(true);
    const result = await update({ environmentId, input: { patch: { usageCard: next } } });
    setSaving(false);
    setError(usageCommandError(result, m));
  };
  const host = environments.get(environmentId)?.entry.target.label ?? environmentId;
  return (
    <div className="mt-2 max-h-80 space-y-1 overflow-auto rounded-xl border p-3">
      <p className="mb-2 text-xs text-muted-foreground">{gt`Saved on ${{ host }}. Hiding a row only changes thread cards.`}</p>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {usageCardOptions(environments, card, m).map(
        ({ key, label, child, pin, visible, toggle }) => (
          <div key={key} className="flex min-h-8 items-center gap-2">
            <span
              className={
                child
                  ? "min-w-0 flex-1 truncate ps-5 text-xs text-muted-foreground"
                  : "min-w-0 flex-1 truncate text-sm font-medium"
              }
            >
              {label}
            </span>
            {pin ? (
              <Button
                size="xs"
                variant={pin.selected ? "secondary" : "ghost"}
                aria-label={gt`Pin ${{ label }}`}
                aria-pressed={pin.selected}
                disabled={saving}
                onClick={() => void save(pin.next)}
              >
                <PinIcon className="size-3" fill={pin.selected ? "currentColor" : "none"} />
              </Button>
            ) : null}
            <Switch
              aria-label={label}
              checked={visible}
              disabled={saving}
              onCheckedChange={() => void save(toggle)}
            />
          </div>
        ),
      )}
    </div>
  );
}
