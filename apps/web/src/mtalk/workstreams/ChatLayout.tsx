import { useLayoutEffect, useState, type CSSProperties, type ReactNode } from "react";
import { T, useGT } from "gt-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { WorkstreamThreadOpenContext } from "./chatContext";
import { Button } from "../../components/ui/button";
import { observeResize } from "../../lib/observeResize";

export function WorkstreamChatLayout({
  chat,
  overview,
  tabs,
  selected,
  open,
  select,
  close,
  renderThread,
  completionKey = null,
  sendVersion = 0,
  openLead,
  openHistory,
}: {
  chat: ReactNode;
  overview: ReactNode;
  tabs: readonly (ScopedThreadRef & { title: string })[];
  selected: string;
  open: (ref: ScopedThreadRef) => void;
  select: (key: string) => void;
  close: (key: string) => void;
  renderThread: (ref: ScopedThreadRef) => ReactNode;
  completionKey?: string | null;
  sendVersion?: number;
  openLead?: (() => void) | undefined;
  openHistory?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [panelVisible, setPanelVisible] = useState(false);
  const [height, setHeight] = useState<"bar" | "peek" | "expanded">("bar");
  const [observed, setObserved] = useState({
    completionKey,
    lastCompletionKey: completionKey,
    sendVersion,
    sent: false,
  });
  if (observed.completionKey !== completionKey || observed.sendVersion !== sendVersion) {
    setObserved({
      completionKey,
      lastCompletionKey: completionKey ?? observed.lastCompletionKey,
      sendVersion,
      sent: observed.sent || observed.sendVersion !== sendVersion,
    });
    if (observed.sendVersion !== sendVersion)
      setHeight((current) => (current === "peek" ? "bar" : current));
    else if (
      completionKey &&
      completionKey !== observed.lastCompletionKey &&
      (observed.lastCompletionKey !== null || observed.sent)
    )
      setHeight((current) => (current === "expanded" ? current : "peek"));
  }
  const [chatElement, setChatElement] = useState<HTMLDivElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new peek resumes ChatView's own timeline follow after the reader has scrolled up
  useLayoutEffect(() => {
    if (height === "peek" && completionKey)
      chatElement?.querySelector<HTMLButtonElement>("[data-scroll-to-end]")?.click();
  }, [chatElement, height, completionKey]);
  const [composerHeight, setComposerHeight] = useState(160);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ChatView's absolute composer can grow with drafts, attachments, and banners, and may mount after its thread loads
  useLayoutEffect(() => {
    if (!chatElement) return;
    let overlay: HTMLElement | null = null;
    let stopResize: (() => void) | undefined;
    const attach = () => {
      const next = chatElement.querySelector<HTMLElement>('[data-chat-composer-overlay="true"]');
      if (next === overlay) return;
      stopResize?.();
      overlay = next;
      if (overlay) {
        setComposerHeight(Math.ceil(overlay.getBoundingClientRect().height));
        stopResize = observeResize(overlay, () => {
          if (overlay) setComposerHeight(Math.ceil(overlay.getBoundingClientRect().height));
        });
      }
    };
    const mutation = new MutationObserver(attach);
    mutation.observe(chatElement, { childList: true, subtree: true });
    attach();
    return () => {
      stopResize?.();
      mutation.disconnect();
    };
  }, [chatElement]);
  const beside = (ref: ScopedThreadRef) => {
    open(ref);
    setPanelVisible(true);
  };
  const active = tabs.find((t) => threadKey(t) === selected) ?? tabs[0];
  return (
    <WorkstreamThreadOpenContext value={beside}>
      <div
        className="@container relative flex min-h-0 flex-1 flex-col"
        onKeyDown={(event) => {
          if (
            event.defaultPrevented ||
            !(event.target instanceof Node) ||
            !event.currentTarget.contains(event.target)
          )
            return;
          if (event.key === "Escape") {
            if (
              height !== "bar" &&
              chatElement?.closest("[data-workstream-dock]")?.contains(event.target)
            ) {
              event.preventDefault();
              setHeight("bar");
              chatElement
                ?.querySelector<HTMLElement>(
                  '[data-chat-composer-overlay] [contenteditable="true"], [data-chat-composer-overlay] textarea',
                )
                ?.focus();
            } else if (panelVisible) {
              const panel = event.currentTarget.querySelector<HTMLElement>(
                "[data-workstream-member-panel]",
              );
              if (panel && getComputedStyle(panel).position === "absolute") {
                event.preventDefault();
                setPanelVisible(false);
              }
            }
          }
          if ((event.metaKey || event.ctrlKey) && event.key === "w" && active) {
            event.preventDefault();
            close(threadKey(active));
          }
        }}
      >
        <div
          className={`relative grid min-h-0 flex-1 grid-cols-1 ${active ? "@min-[1080px]:grid-cols-[minmax(0,1.2fr)_minmax(360px,1fr)]" : ""}`}
        >
          <main
            className={`relative flex min-h-0 min-w-0 flex-col ${active && panelVisible ? "invisible @min-[1080px]:visible" : ""}`}
            aria-label={gt`Workstream`}
          >
            <div
              className={`min-h-0 flex-1 overflow-auto ${height === "expanded" ? "invisible @min-[1080px]:visible" : ""}`}
              aria-label={gt`Workstream overview`}
            >
              {overview}
            </div>
            <section
              aria-label={gt`Workstream chat`}
              data-workstream-dock={height}
              style={{ "--workstream-composer-height": `${composerHeight}px` } as CSSProperties}
              className={`z-10 flex shrink-0 flex-col border-t bg-background ${height === "expanded" ? "absolute inset-0 @min-[1080px]:static @min-[1080px]:min-h-[calc(var(--workstream-composer-height)+2.5rem)] @min-[1080px]:basis-3/5" : ""}`}
            >
              {openLead || active || height === "peek" ? (
                <div
                  className={`flex shrink-0 items-center justify-end gap-1 border-b px-2 py-1 ${!openLead && height !== "peek" ? "@min-[1080px]:hidden" : ""}`}
                >
                  {active ? (
                    <div className="mr-auto @min-[1080px]:hidden">
                      <Button size="sm" variant="ghost" onClick={() => setPanelVisible(true)}>
                        <span className="max-w-20 truncate">{active.title}</span>
                      </Button>
                    </div>
                  ) : null}
                  {openLead ? (
                    <Button size="sm" variant="ghost" onClick={openLead}>
                      <T>Open thread</T>
                    </Button>
                  ) : null}
                  {openLead ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-expanded={openHistory ? undefined : height === "expanded"}
                      onClick={
                        openHistory ?? (() => setHeight(height === "expanded" ? "bar" : "expanded"))
                      }
                    >
                      {height === "expanded" ? <T>Collapse history</T> : <T>Expand history</T>}
                    </Button>
                  ) : null}
                  {height === "peek" ? (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt`Dismiss reply`}
                      onClick={() => setHeight("bar")}
                    >
                      ×
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <div
                ref={setChatElement}
                className={`flex min-h-0 flex-col overflow-hidden ${height === "expanded" ? "flex-1" : height === "peek" ? "h-[calc(var(--workstream-composer-height)+7.5rem)]" : "h-(--workstream-composer-height) [&_[data-workspace-area=conversation]]:invisible [&_[data-scroll-to-end]]:hidden"}`}
              >
                {chat}
              </div>
            </section>
          </main>
          {active ? (
            <aside
              data-workstream-member-panel
              className={`${panelVisible ? "flex" : "hidden"} absolute inset-0 z-20 min-h-0 min-w-0 flex-col border-l bg-background @min-[1080px]:static @min-[1080px]:flex`}
              aria-label={gt`Member thread`}
            >
              <div className="shrink-0 border-b p-1 @min-[1080px]:hidden">
                <Button size="sm" variant="ghost" onClick={() => setPanelVisible(false)}>
                  <T>Back to workstream</T>
                </Button>
              </div>
              <div
                className="flex shrink-0 items-center gap-1 overflow-x-auto border-b p-2"
                role="tablist"
                aria-label={gt`Workstream panels`}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                  const keys = tabs.map(threadKey);
                  const next =
                    (keys.indexOf(threadKey(active)) +
                      (event.key === "ArrowRight" ? 1 : -1) +
                      keys.length) %
                    keys.length;
                  event.preventDefault();
                  select(keys[next]!);
                  event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
                }}
              >
                {tabs.map((t) => (
                  <div key={threadKey(t)} className="flex shrink-0 items-center">
                    <button
                      role="tab"
                      aria-selected={threadKey(active) === threadKey(t)}
                      onClick={() => select(threadKey(t))}
                      className="max-w-44 truncate rounded px-3 py-1.5 text-sm aria-selected:bg-secondary"
                    >
                      {t.title}
                    </button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={gt`Close ${{ title: t.title }}`}
                      onClick={() => close(threadKey(t))}
                    >
                      ×
                    </Button>
                  </div>
                ))}
              </div>
              <div role="tabpanel" className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {renderThread(active)}
              </div>
            </aside>
          ) : null}
        </div>
      </div>
    </WorkstreamThreadOpenContext>
  );
}
