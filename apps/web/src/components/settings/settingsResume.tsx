import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { useLocation } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext, useLayoutEffect, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { holdScrollTop } from "../pullRequest/holdLinkedNodeInView";
import type { SettingsScopeSearch } from "./settingsScope";
import { SETTINGS_SECTION_LABELS, type SettingsPath } from "./settingsSearch";

declare module "@tanstack/react-router" {
  interface HistoryState {
    resumeSettings?: boolean;
  }
}

type Page = SettingsPath | "/settings/open-source-licenses";

type Targets = {
  provider: ProviderInstanceId | undefined;
  machine: EnvironmentId | null;
};

function createView() {
  const targets: Targets = { provider: undefined, machine: null };
  return {
    expanded: new Set<string>(),
    scroll: new Map<string, number>(),
    targets,
    remember<K extends keyof Targets>(key: K, value: Targets[K]) {
      targets[key] = value;
    },
  };
}

const ViewContext = createContext<ReturnType<typeof createView> | null>(null);
export const SettingsMachineContext = createContext<EnvironmentId | null>(null);

// Keep one committed screen in this window. Never retain a form, sign-in URL or dialog.
let last:
  | { to: Page; search: SettingsScopeSearch; view: ReturnType<typeof createView> }
  | undefined;

export function settingsDestination() {
  if (!last) return { to: "/settings/general" as const };
  return { to: last.to, search: last.search, state: { resumeSettings: true } };
}

export function SettingsViewProvider({
  pathname,
  search: { project, machine, checkout },
  children,
}: {
  pathname: string;
  search: SettingsScopeSearch;
  children: ReactNode;
}) {
  const resume = useLocation({ select: (location) => location.state.resumeSettings });
  const [view] = useState(() =>
    resume &&
    last?.to === pathname &&
    last.search.machine === machine &&
    last.search.project === project &&
    last.search.checkout === checkout
      ? last.view
      : createView(),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only rendered pages count, never a pending or preloaded section
  useLayoutEffect(() => {
    if (
      Object.hasOwn(SETTINGS_SECTION_LABELS, pathname) ||
      pathname === "/settings/open-source-licenses"
    ) {
      last = { to: pathname as Page, search: { project, machine, checkout }, view };
    }
  }, [pathname, project, machine, checkout, view]);
  return <ViewContext value={view}>{children}</ViewContext>;
}

export function useSettingsTarget<K extends keyof Targets>(key: K) {
  return useContext(ViewContext)?.targets[key];
}

export function useRememberSettingsTarget<K extends keyof Targets>(key: K, value: Targets[K]) {
  const view = useContext(ViewContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the displayed target can change when the server catalog refreshes
  useLayoutEffect(() => {
    view?.remember(key, value);
  }, [view, key, value]);
}

function useViewKey(id: string) {
  const machine = useContext(SettingsMachineContext);
  return machine ? JSON.stringify([machine, id]) : id;
}

export function useSettingsFold(section: string) {
  const id = useViewKey(section);
  const view = useContext(ViewContext);
  const [open, setOpen] = useState(() => view?.expanded.has(id) ?? false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- include sections opened by search as well as by the user
  useLayoutEffect(() => {
    if (open) view?.expanded.add(id);
    else view?.expanded.delete(id);
  }, [view, id, open]);
  return [open, setOpen] as const;
}

export function useSettingsScroll(area: string) {
  const key = useViewKey(area);
  const view = useContext(ViewContext);
  return useStableCallback((node: HTMLDivElement | null) => {
    if (!node || !view) return;
    const viewport = node.closest<HTMLElement>(
      '[data-slot="scroll-area-viewport"], [data-settings-page-scroll]',
    );
    if (!viewport) return;
    const top = view.scroll.get(key) ?? 0;
    let restoring = top > 0;
    const stop = restoring
      ? holdScrollTop(viewport, top, () => {
          restoring = false;
        })
      : undefined;
    // The closing dialog hides its contents before ref cleanup, when scrollTop is already zero.
    const remember = () => {
      if (restoring && Math.abs(viewport.scrollTop - top) < 1) stop?.();
      if (!restoring) view.scroll.set(key, viewport.scrollTop);
    };
    viewport.addEventListener("scroll", remember);
    return () => {
      stop?.();
      viewport.removeEventListener("scroll", remember);
    };
  });
}
