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
  fleetHeader,
  tabs,
  selected,
  open,
  select,
  close,
  renderThread,
  openLead,
}: {
  chat: ReactNode;
  overview: ReactNode;
  fleetHeader?: ReactNode;
  tabs: readonly (ScopedThreadRef & { title: string })[];
  selected: string;
  open: (ref: ScopedThreadRef) => void;
  select: (key: string) => void;
  close: (key: string) => void;
  renderThread: (ref: ScopedThreadRef) => ReactNode;
  openLead?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [panelVisible, setPanelVisible] = useState(false);
  const [chatElement, setChatElement] = useState<HTMLDivElement | null>(null);
  const [hasComposer, setHasComposer] = useState(false);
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
      setHasComposer(!!overlay);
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
            if (panelVisible) {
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
            className={`group/ws-main relative flex min-h-0 min-w-0 flex-col ${active && panelVisible ? "invisible @min-[1080px]:visible" : ""}`}
            aria-label={gt`Workstream`}
          >
            {!active && fleetHeader ? (
              <aside
                aria-label={gt`Usage`}
                className="absolute top-3 right-3 z-20 hidden w-(--thread-details-panel-width) @min-[1080px]:block"
              >
                {fleetHeader}
              </aside>
            ) : null}
            <div
              className={`min-h-0 flex-1 overflow-auto ${!active ? "group-has-[[data-thread-details-fleet-header]]/ws-main:@min-[1080px]:@max-[1540px]:pr-76" : ""}`}
              aria-label={gt`Workstream overview`}
            >
              {overview}
            </div>
            <section
              aria-label={gt`Workstream chat`}
              data-workstream-dock="bar"
              style={{ "--workstream-composer-height": `${composerHeight}px` } as CSSProperties}
              className="z-10 flex shrink-0 flex-col border-t bg-background"
            >
              {openLead || active ? (
                <div
                  className={`flex shrink-0 items-center justify-end gap-1 border-b px-2 py-1 ${!openLead ? "@min-[1080px]:hidden" : ""}`}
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
                </div>
              ) : null}
              <div
                ref={setChatElement}
                className={`flex min-h-0 flex-col ${hasComposer ? "overflow-hidden h-(--workstream-composer-height)" : "max-h-96 overflow-auto"} [&_[data-workspace-area=conversation]]:invisible [&_[data-scroll-to-end]]:hidden`}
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
                  <div
                    key={threadKey(t)}
                    className="flex shrink-0 items-center rounded-md border pr-0.5 hover:bg-accent/60 has-[[aria-selected=true]]:bg-accent"
                  >
                    <button
                      role="tab"
                      aria-selected={threadKey(active) === threadKey(t)}
                      onClick={() => select(threadKey(t))}
                      className="max-w-44 truncate rounded-md py-1 pr-1 pl-2.5 text-sm text-muted-foreground hover:text-foreground aria-selected:text-foreground"
                    >
                      {t.title}
                    </button>
                    <Button
                      variant="ghost-muted"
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
