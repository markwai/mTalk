import type {
  EnvironmentId,
  SecretReference,
  UnifiedSettings,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { usageSourceDraft } from "@t3tools/client-runtime/mtalk/usage/sources";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { Label } from "../ui/label";

/** Send the management key once to server secret storage; settings retain only a redaction marker. */
export function AddUsageLimitSourceDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  sources,
  kind = "cliproxy",
  editId,
  allowFile,
}: {
  readonly editId?: UsageLimitSourceId | undefined;
  readonly allowFile?: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly kind?: "cliproxy" | "http";
  readonly sources: UnifiedSettings["usageLimitSources"];
}) {
  const gt = useGT();
  const formId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const source = editId ? sources[editId] : undefined;
  const [label, setLabel] = useState(source?.label ?? "");
  const [url, setUrl] = useState(source?.url ?? "");
  const [keep, setKeep] = useState(!!source?.managementKey || !!source?.managementKeyFile);
  const [fileMode, setFileMode] = useState(false);
  const [file, setFile] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const secretSources = useSecretSources(environmentId);
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>("");
  const [keyValid, setKeyValid] = useState(true);
  const managementKey = typeof keyDraft === "string" ? keyDraft.trim() : keyDraft;
  const http = kind === "http";
  const draft = usageSourceDraft({
    kind,
    id: editId,
    sources,
    address: url,
    label,
    file: fileMode ? file : "",
    managementKey,
    keep,
  });
  const canSave =
    !!draft && !saving && (!editId || !!source) && (keep || (fileMode ? !!file.trim() : keyValid));

  const reset = () => {
    setLabel("");
    setUrl("");
    setKeyDraft("");
    setKeyValid(true);
  };

  const save = () => {
    if (!canSave || !draft) return;
    setSaving(true);
    setFailed(false);
    updateSettings(draft, {
      onSaved: () => {
        setSaving(false);
        reset();
        onOpenChange(false);
      },
      onFailed: () => {
        setSaving(false);
        setFailed(true);
      },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {editId ? (
              <T>Edit usage source</T>
            ) : http ? (
              <T>Add an HTTP quota source</T>
            ) : (
              <T>Add a CLIProxyAPI hub</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {http ? (
              <T>
                Read quotas from an endpoint on <Var>{environmentLabel}</Var>.
              </T>
            ) : (
              <T>
                Show the quota of every Codex, Claude, and Grok account the hub pools, next to the
                providers on <Var>{environmentLabel}</Var>. The key stays on that server.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-url">
                {http ? <T>Endpoint URL</T> : <T>Hub URL</T>}
              </Label>
              <Input
                id="usage-source-url"
                placeholder="https://hub.example.ts.net:8318"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                autoFocus
              />
            </div>
            {source?.managementKey || source?.managementKeyFile ? (
              <label className="flex items-center justify-between gap-2 text-sm">
                <T>Keep saved key</T>
                <Switch checked={keep} onCheckedChange={setKeep} />
              </label>
            ) : null}
            {keep && source?.managementKeyFile ? (
              <p className="text-xs break-all">{source.managementKeyFile}</p>
            ) : null}
            {!keep && allowFile ? (
              <label className="flex items-center justify-between gap-2 text-sm">
                <T>Read from file on this Mac</T>
                <Switch checked={fileMode} onCheckedChange={setFileMode} />
              </label>
            ) : null}
            {!keep && fileMode ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-file">
                  <T>Absolute path to owner-only file (0600)</T>
                </Label>
                <Input
                  id="usage-file"
                  value={file}
                  onChange={(event) => setFile(event.target.value)}
                />
              </div>
            ) : null}
            {!keep && !fileMode ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-key">
                  {http ? <T>Bearer token (optional)</T> : <T>Management key</T>}
                </Label>
                <SecretSourceInput
                  id="usage-source-key"
                  aria-label={http ? gt`Bearer token (optional)` : gt`Management key`}
                  value={keyDraft}
                  sources={secretSources}
                  environmentId={environmentId}
                  onChange={(event) => setKeyDraft(event.target.value)}
                  onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                  onValidityChange={setKeyValid}
                />
              </div>
            ) : null}
            {url.trim() && !draft ? (
              <p role="alert" className="text-xs text-muted-foreground">
                <T>
                  Use a unique URL without credentials or query parameters. Keys require HTTPS or
                  loopback. Replace the key when changing the URL.
                </T>
              </p>
            ) : null}
            {failed ? (
              <p role="alert" className="text-xs text-destructive">
                <T>Could not save source. Check the address, key and permissions.</T>
              </p>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-label">
                <T>Label (optional)</T>
              </Label>
              <Input
                id="usage-source-label"
                dir="auto"
                placeholder={gt`Defaults to the hub's host name`}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            {editId ? <T>Save</T> : http ? <T>Add source</T> : <T>Add hub</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
