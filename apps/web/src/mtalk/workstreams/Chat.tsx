import { useAtomValue } from "@effect/atom-react";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { useComposerDraftStore } from "../../composerDraftStore";
import { pruneWorkstreamTabs, recoverFirstLaunch } from "./chatState.logic";
import { dictionary } from "./dictionary";
import { hideLeadSetup } from "./chatTimeline";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { useEffect, useState, useRef, type ReactNode } from "react";
import { WorkstreamFullThreadContext } from "./chatContext";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useGT, T } from "gt-react";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { threadKey, type Workstream } from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import ChatView from "../../components/ChatView";
import WorkflowThreadPane from "../../components/workflows/WorkflowThreadPane";
import { ComposerHandleContext } from "../../composerHandleContext";
import { BackgroundThreadContext } from "../../components/chat/backgroundThread";
import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkstreamAvailability } from "./availability";
import { environmentServerConfigsAtom } from "../../state/server";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { resolveProjectDefaultProviderModelSelection } from "../../providerInstances";
import { newMessageId, newThreadId } from "../../lib/utils";
import { useWorkstreams } from "./hooks";
import { commands } from "./state";
import { WorkstreamChatLayout } from "./ChatLayout";
import { useWorkstreamDrafts } from "./actionState";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useNavigate } from "@tanstack/react-router";
import { buildThreadRouteParams } from "../../threadRoutes";

export function WorkstreamChat({
  workstream: w,
  overview,
}: {
  workstream: Workstream;
  overview: ReactNode;
}) {
  const data = useWorkstreams();
  const gt = useGT();
  const navigate = useNavigate();
  const [createdLead, setCreatedLead] = useState<ScopedThreadRef | null>(null);
  const lead = w.lead ?? createdLead;
  const [sendVersion, setSendVersion] = useState(0);
  const leadRun = lead
    ? data.shells.find((s) => s.environmentId === lead.environmentId && s.id === lead.threadId)
        ?.latestRun
    : null;
  const completionKey = leadRun?.completedAt
    ? `${lead?.environmentId}:${lead?.threadId}:${leadRun.runId}:${leadRun.completedAt}`
    : null;
  const ids = useConnectedEnvironmentIds();
  const permitted = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const machine =
    lead?.environmentId ??
    data.organizer ??
    [...ids].sort().find((id) => permitted.has(id) && data.machineStatuses.has(id)) ??
    null;
  const access = useWorkstreamAvailability(machine);
  const linked = useLinkedEnvironments(machine);
  const view = useWorkstreamDrafts();
  const loaded = useAtomValue(liveShellEnvironmentIdsAtom);
  const savedTabs = view.tabs[w.name] ?? [];
  // Tabs opened on purpose this session (links, refusal cards, new threads) skip the membership
  // check; saved tabs from earlier sessions are pruned once their machine proves them gone.
  const [openedHere, setOpenedHere] = useState(() => new Set<string>());
  const tabs = data.environments.isReady
    ? pruneWorkstreamTabs(
        savedTabs,
        data.environments.presentationById,
        loaded,
        w.threads,
        openedHere,
      )
    : savedTabs;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retire saved references once authoritative machine state proves they no longer belong here
  useEffect(() => {
    if (tabs.length === savedTabs.length) return;
    useWorkstreamDrafts.setState((s) => ({
      tabs: dictionary<readonly ScopedThreadRef[]>(s.tabs, { [w.name]: tabs }),
      panel: dictionary(s.panel, {
        [w.name]: tabs.some((t) => threadKey(t) === s.panel[w.name])
          ? s.panel[w.name]!
          : "overview",
      }),
    }));
  }, [tabs, savedTabs, w.name]);
  const setTabs = (
    next:
      | readonly ScopedThreadRef[]
      | ((current: readonly ScopedThreadRef[]) => readonly ScopedThreadRef[]),
  ) =>
    useWorkstreamDrafts.setState((s) => ({
      tabs: dictionary(s.tabs, {
        [w.name]: typeof next === "function" ? next(s.tabs[w.name] ?? []) : next,
      }),
    }));
  const selected = view.panel[w.name] ?? "overview";
  const select = (key: string) =>
    useWorkstreamDrafts.setState((s) => ({ panel: dictionary(s.panel, { [w.name]: key }) }));
  const open = (ref: ScopedThreadRef) => {
    setOpenedHere((current) => new Set([...current, threadKey(ref)]));
    setTabs((current) =>
      current.some((t) => threadKey(t) === threadKey(ref)) ? current : [...current, ref],
    );
    select(threadKey(ref));
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const scratch = useScratchProject();
  const snapshot = useAtomCommand(commands.snapshot, { reportFailure: false });
  const launch = useAtomCommand(commands.launch, { reportFailure: false });
  const first = useRef<{
    threadId: ReturnType<typeof newThreadId>;
    messageId: ReturnType<typeof newMessageId>;
  } | null>(null);
  const drafts = useWorkstreamDrafts();
  const text = drafts.chat[w.name] ?? "";
  const setText = (text: string) =>
    useWorkstreamDrafts.setState((s) => ({ chat: dictionary(s.chat, { [w.name]: text }) }));
  const refresh = useStableCallback(async (requestedThreadId?: ThreadId) => {
    const threadId = requestedThreadId ?? lead?.threadId;
    if (!machine || !threadId) return false;
    const result = await snapshot({
      environmentId: machine,
      input: {
        name: w.name,
        leadThreadId: threadId,
        goal: data.goals[w.name] ?? data.briefs[w.name]?.goal ?? "",
        members: w.threads.slice(0, 300).map((t) => {
          const d = data.digests.find((d) => threadKey(d) === threadKey(t));
          const env = data.environments.presentationById.get(t.environmentId);
          return {
            environmentId: t.environmentId,
            threadId: t.threadId,
            title: t.title,
            projectId:
              data.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId)
                ?.projectId ?? null,
            machine: env?.entry.target.label ?? "",
            state: t.settledAt
              ? "settled"
              : t.waiting
                ? "awaiting approval or question"
                : t.failed
                  ? "failed"
                  : t.working
                    ? "working"
                    : "idle",
            lastUser: d?.lastUser ?? "",
            lastAssistant: d?.lastAssistant ?? "",
            reachable:
              (t.environmentId === machine || linked.has(t.environmentId)) &&
              env?.connection.phase === "connected" &&
              t.automaticEligible !== false,
          };
        }),
        prs: w.lanes
          .filter(
            (l, index, lanes) =>
              l.pr?.snapshot && lanes.findIndex((other) => other.key === l.key) === index,
          )
          .flatMap((l) =>
            l.pr
              ? [
                  {
                    number: l.pr.number,
                    title: l.title.slice(0, 120),
                    status: l.phase?.kind ?? l.tone,
                  },
                ]
              : [],
          )
          .slice(0, 40),
      },
    });
    setError(result._tag !== "Success");
    return result._tag === "Success";
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- launched members and changing requests refresh the lead's durable snapshot during a run
  useEffect(() => {
    if (lead) void refresh(lead.threadId);
  }, [lead, refresh]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a partially successful launch can expose the lead before its first user send succeeds
  useEffect(() => {
    if (busy || !lead || !text) return;
    recoverFirstLaunch(text, lead, {
      draft: (ref) => useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "",
      restore: (ref, prompt) => useComposerDraftStore.getState().setPrompt(ref, prompt),
      clear: () =>
        useWorkstreamDrafts.setState((s) => ({ chat: dictionary(s.chat, { [w.name]: "" }) })),
    });
  }, [busy, lead, text, w.name]);
  const start = async () => {
    if (!machine || !access.canOperate || !text.trim() || busy) return;
    setBusy(true);
    const project = await scratch.openScratchProject(machine);
    const config = appAtomRegistry.get(environmentServerConfigsAtom).get(machine);
    const modelSelection =
      config?.settings.defaultModelSelection ??
      (config
        ? resolveProjectDefaultProviderModelSelection(
            config.providers,
            config.settings,
            project?.id ?? null,
          )
        : null);
    if (!project || !modelSelection) {
      setError(true);
      setBusy(false);
      return;
    }
    const identity = first.current ?? { threadId: newThreadId(), messageId: newMessageId() };
    first.current = identity;
    if (!(await refresh(identity.threadId))) {
      setBusy(false);
      return;
    }
    setSendVersion((version) => version + 1);
    const result = await launch({
      environmentId: machine,
      input: { name: w.name, ...identity, projectId: project.id, modelSelection, text },
    });
    setError(result._tag !== "Success");
    if (result._tag === "Success") {
      setCreatedLead(scopeThreadRef(machine, result.value.threadId));
      setText("");
    }
    setBusy(false);
  };
  const returns = (
    <div className="max-h-64 shrink-0 space-y-2 overflow-auto">
      {error ? (
        <div role="alert" className="p-3 text-sm text-destructive">
          <T>
            Couldn't refresh or send. Your message is still here. Check the machine connection and
            try again.
          </T>
          {text && !lead ? (
            <>
              <p className="whitespace-pre-wrap">{text}</p>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  void start();
                }}
              >
                <T>Retry</T>
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
  const openFullThread = (ref: ScopedThreadRef) => {
    if (
      data.environments.presentationById.get(ref.environmentId)?.connection.phase === "connected" ||
      !machine
    )
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    else
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams({ ...ref, viaEnvironmentId: machine }),
      });
  };
  const openFull = () => {
    if (lead) openFullThread(lead);
  };
  const chat = lead ? (
    <WorkstreamFullThreadContext value={openFull}>
      <div data-side-chat-pane className="flex min-h-0 flex-1 flex-col">
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatView
              environmentId={lead.environmentId}
              threadId={lead.threadId}
              routeKind="server"
              embedded={{ hostRef: lead, openToolDiff: openFull, runShellCommand: openFull }}
              beforeSend={() => {
                setSendVersion((version) => version + 1);
                return refresh();
              }}
              composerTop={returns}
              filterTimelineItems={hideLeadSetup}
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      </div>
    </WorkstreamFullThreadContext>
  ) : (
    <div className="flex min-h-0 flex-1 flex-col justify-end">
      <div data-chat-composer-overlay="true" className="shrink-0 p-4">
        {returns}
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            void start();
          }}
        >
          <Textarea
            aria-label={gt`Message workstream`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void start();
              }
            }}
            placeholder={gt`Talk to this workstream. It forwards your words to a member or starts a new thread.`}
          />
          <div className="flex justify-between">
            <p className="text-xs text-muted-foreground">
              <T>Default model · Full access · Scratch folder</T>
            </p>
            <Button type="submit" disabled={busy || !machine || !access.canOperate || !text.trim()}>
              <T>Send</T>
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
  return (
    <WorkstreamChatLayout
      chat={chat}
      overview={overview}
      completionKey={completionKey}
      sendVersion={sendVersion}
      openLead={lead ? openFull : undefined}
      tabs={tabs.map((t) => ({
        ...t,
        title: data.threads.find((m) => threadKey(m) === threadKey(t))?.title ?? gt`Thread`,
      }))}
      selected={selected}
      open={open}
      select={select}
      close={(key) => {
        setTabs(tabs.filter((t) => threadKey(t) !== key));
        if (selected === key) select("overview");
      }}
      renderThread={(ref) => (
        <WorkstreamFullThreadContext value={() => openFullThread(ref)}>
          <div className="flex justify-end border-b p-1">
            <Button size="sm" variant="ghost" onClick={() => openFullThread(ref)}>
              <T>Open thread</T>
            </Button>
          </div>
          <WorkflowThreadPane
            key={threadKey(ref)}
            viaEnvironmentId={machine ?? ref.environmentId}
            threadRef={ref}
          />
        </WorkstreamFullThreadContext>
      )}
    />
  );
}
