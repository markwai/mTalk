import { useState, type ReactNode } from "react";
import { T, useGT } from "gt-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { WorkstreamThreadOpenContext } from "./chatContext";
import { Button } from "../../components/ui/button";

export function WorkstreamChatLayout({
  chat,
  overview,
  tabs,
  selected,
  open,
  select,
  close,
  renderThread,
}: {
  chat: ReactNode;
  overview: ReactNode;
  tabs: readonly (ScopedThreadRef & { title: string })[];
  selected: string;
  open: (ref: ScopedThreadRef) => void;
  select: (key: string) => void;
  close: (key: string) => void;
  renderThread: (ref: ScopedThreadRef) => ReactNode;
}) {
  const gt = useGT();
  const [panelVisible, setPanelVisible] = useState(false);
  const beside = (ref: ScopedThreadRef) => {
    open(ref);
    setPanelVisible(true);
  };
  const active = tabs.find((t) => threadKey(t) === selected);
  return (
    <WorkstreamThreadOpenContext value={beside}>
      <div
        className="@container flex min-h-0 flex-1 flex-col"
        onKeyDown={(event) => {
          if (event.defaultPrevented) return;
          if (event.key === "Escape" && panelVisible) {
            event.preventDefault();
            setPanelVisible(false);
          }
          if ((event.metaKey || event.ctrlKey) && event.key === "w" && active) {
            event.preventDefault();
            close(selected);
          }
        }}
      >
        <nav
          className="flex shrink-0 gap-2 border-b px-3 py-1 @min-[1080px]:hidden"
          aria-label={gt`Workstream view`}
        >
          <Button variant="ghost" size="sm" onClick={() => setPanelVisible(false)}>
            <T>Chat</T>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              select("overview");
              setPanelVisible(true);
            }}
          >
            <T>Overview</T>
          </Button>
        </nav>
        <div className="grid min-h-0 flex-1 grid-cols-1 @min-[1080px]:grid-cols-[minmax(0,1.2fr)_minmax(360px,1fr)]">
          <main
            className={`${panelVisible ? "hidden @min-[1080px]:flex" : "flex"} min-h-0 min-w-0 flex-col`}
            aria-label={gt`Workstream chat`}
          >
            {chat}
          </main>
          <aside
            className={`${panelVisible ? "flex" : "hidden @min-[1080px]:flex"} min-h-0 min-w-0 flex-col border-l`}
            aria-label={gt`Beside chat`}
          >
            <div
              className={`${tabs.length ? "flex" : "hidden @min-[1080px]:flex"} shrink-0 items-center gap-1 overflow-x-auto border-b p-2`}
              role="tablist"
              aria-label={gt`Workstream panels`}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                const keys = ["overview", ...tabs.map(threadKey)];
                const next =
                  (Math.max(0, keys.indexOf(selected)) +
                    (event.key === "ArrowRight" ? 1 : -1) +
                    keys.length) %
                  keys.length;
                event.preventDefault();
                select(keys[next]!);
                event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
              }}
            >
              <button
                role="tab"
                aria-selected={!active}
                onClick={() => select("overview")}
                className="hidden shrink-0 rounded px-3 py-1.5 text-sm aria-selected:bg-secondary @min-[1080px]:block"
              >
                <T>Overview</T>
              </button>
              {tabs.map((t) => (
                <div key={threadKey(t)} className="flex shrink-0 items-center">
                  <button
                    role="tab"
                    aria-selected={selected === threadKey(t)}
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
            <div
              role="tabpanel"
              className={`flex min-h-0 flex-1 flex-col ${active ? "overflow-hidden" : "overflow-auto"}`}
            >
              {active ? renderThread(active) : overview}
            </div>
          </aside>
        </div>
      </div>
    </WorkstreamThreadOpenContext>
  );
}
