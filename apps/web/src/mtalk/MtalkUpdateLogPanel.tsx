import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  type MtalkUpdateLogResult,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { FileTextIcon, RefreshCwIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { mtalkRemoteEnvironment } from "./remoteState";

interface LogViewState {
  readonly loading: boolean;
  readonly result: MtalkUpdateLogResult | null;
  readonly error: string | null;
}

export function useMtalkUpdateLogLoader(environmentId: EnvironmentId) {
  const gt = useGT();
  const resolve = useMessages();
  const canReadDiagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const fetchLog = useAtomCommand(mtalkRemoteEnvironment.updateLog, { reportFailure: false });
  const [state, setState] = useState<LogViewState>({ loading: false, result: null, error: null });
  const seqRef = useRef(0);

  const load = async () => {
    const seq = (seqRef.current += 1);
    setState((prev) => ({ ...prev, loading: true, error: null }));
    const res = await fetchLog({ environmentId, input: {} });
    if (seq !== seqRef.current) return;
    if (res._tag === "Success") {
      setState({ loading: false, result: res.value, error: null });
      return;
    }
    const err = squashAtomCommandFailure(res);
    setState({
      loading: false,
      result: null,
      error: thrownErrorMessage(err, resolve) ?? gt`Could not load update log.`,
    });
  };

  return { canReadDiagnostics, state, load };
}

export function MtalkUpdateLogInline({
  environmentId,
  connected,
  open,
  onOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { canReadDiagnostics, state, load } = useMtalkUpdateLogLoader(environmentId);

  if (!canReadDiagnostics) return null;

  const toggle = () => {
    if (open) {
      onOpenChange(false);
      return;
    }
    onOpenChange(true);
    void load();
  };

  return (
    <div className="mt-1 flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <Button size="xs" variant="ghost" disabled={!connected && !open} onClick={toggle}>
          <FileTextIcon className="size-3" />
          {open ? <T>Hide log</T> : <T>View log</T>}
        </Button>
        {open ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={!connected || state.loading}
            onClick={() => void load()}
          >
            <RefreshCwIcon className={`size-3 ${state.loading ? "animate-spin" : ""}`} />
            <T>Refresh</T>
          </Button>
        ) : !connected ? (
          <span className="text-2xs text-muted-foreground">
            <T>Offline</T>
          </span>
        ) : null}
      </div>
      {open ? <MtalkUpdateLogBox state={state} /> : null}
    </div>
  );
}

export function MtalkUpdateLogBox({ state }: { readonly state: LogViewState }) {
  if (state.loading && state.result === null) {
    return (
      <p className="text-2xs text-muted-foreground">
        <T>Loading update log…</T>
      </p>
    );
  }
  if (state.error !== null) {
    return <p className="break-words text-2xs text-destructive">{state.error}</p>;
  }
  if (state.result === null) return null;
  if (!state.result.exists || !state.result.content) {
    return (
      <p className="text-2xs text-muted-foreground">
        <T>No update log recorded on this Mac yet.</T>
      </p>
    );
  }
  return (
    <div className="space-y-1">
      <p className="truncate font-mono text-2xs text-muted-foreground">
        {state.result.logPath}
        {state.result.truncated ? (
          <>
            {" · "}
            <T>latest entries</T>
          </>
        ) : null}
        {state.result.current.releaseTag ? (
          <>
            {" · "}
            <Var>{state.result.current.releaseTag}</Var>
          </>
        ) : null}
      </p>
      <pre className="max-h-48 overflow-auto rounded-md border border-border bg-muted/50 p-2 font-mono text-2xs leading-snug whitespace-pre-wrap break-all text-foreground">
        {state.result.content}
      </pre>
    </div>
  );
}

export function MtalkFleetLogToggle({
  environmentId,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <MtalkUpdateLogInline
      environmentId={environmentId}
      connected={connected}
      open={open}
      onOpenChange={setOpen}
    />
  );
}
