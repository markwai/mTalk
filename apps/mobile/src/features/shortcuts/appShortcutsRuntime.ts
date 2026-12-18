import { getMessages } from "gt-react-native";
import * as QuickActions from "expo-quick-actions";
import { Platform } from "react-native";
import type { NavigationState } from "@react-navigation/native";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { whenRootNavigationReady } from "../../lib/rootNavigation";
import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import { consumePendingIosQuickAction } from "../../native/iosLaunchQuickAction";
import { environmentCatalog } from "../../connection/catalog";
import {
  loadRecentThreadShortcuts,
  saveRecentThreadShortcuts,
  type RecentThreadShortcut,
} from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";
import {
  activeThreadRef,
  buildShortcutActions,
  selectWaitingThreadShortcut,
  shortcutActionsSignature,
  shortcutHref,
  withRecentThreadShortcut,
  type WaitingThreadShortcut,
} from "./appShortcuts";

export interface RecentThreadShortcutsDependencies {
  readonly load: () => Promise<ReadonlyArray<RecentThreadShortcut>>;
  readonly save: (recents: ReadonlyArray<RecentThreadShortcut>) => Promise<void>;
  readonly publish: (
    recents: ReadonlyArray<RecentThreadShortcut>,
    waiting: WaitingThreadShortcut | null,
    archivedThreadKeys: ReadonlySet<string>,
  ) => Promise<void>;
}

/**
 * Keeps the launcher's recent-thread list and active waiting-thread slot. Recording waits for
 * the persisted list so the first thread opened after a cold start cannot clobber older
 * entries, and a failed load never persists its empty fallback over valid history until a real
 * thread open makes the in-memory list the new truth.
 */
export function createRecentThreadShortcuts(dependencies: RecentThreadShortcutsDependencies) {
  let recents: ReadonlyArray<RecentThreadShortcut> | null = null;
  let persistable = false;
  let active: RecentThreadShortcut | null = null;
  let waiting: WaitingThreadShortcut | null = null;
  let archivedThreadKeys: ReadonlySet<string> = new Set();
  let savedEnvironmentIds: ReadonlySet<string> | null = null;
  // Serialize saves so older lists cannot overwrite newer ones.
  let saveQueue: Promise<unknown> = Promise.resolve();

  const isSaved = (thread: { readonly environmentId: string }) =>
    savedEnvironmentIds?.has(thread.environmentId) ?? true;

  const currentWaiting = () => (waiting !== null && isSaved(waiting) ? waiting : null);

  const publish = (list: ReadonlyArray<RecentThreadShortcut>) => {
    void dependencies
      .publish(list, currentWaiting(), archivedThreadKeys)
      .catch((error: unknown) => {
        console.warn("[app-shortcuts] failed to update launcher shortcuts", error);
      });
  };

  const commit = (next: ReadonlyArray<RecentThreadShortcut>) => {
    recents = next;
    if (persistable) {
      saveQueue = saveQueue.then(
        () =>
          dependencies.save(next).catch((error: unknown) => {
            console.warn("[app-shortcuts] failed to persist recent threads", error);
          }),
        () => undefined,
      );
    }
    publish(next);
  };

  const withActive = (list: ReadonlyArray<RecentThreadShortcut>) => {
    if (active === null || !isSaved(active)) return list;
    const next = withRecentThreadShortcut(list, active);
    if (next !== list) persistable = true;
    return next;
  };

  const loaded = dependencies.load().then(
    (threads) => {
      persistable = true;
      commit(withActive(threads.filter(isSaved)));
    },
    (error: unknown) => {
      console.warn("[app-shortcuts] failed to load recent threads", error);
      commit(withActive([]));
    },
  );

  return {
    loaded,
    /** Resolves once every save issued so far has finished. */
    saved: () => saveQueue,
    recordActiveThread(next: RecentThreadShortcut | null): void {
      active = next;
      if (recents === null || next === null) return;
      const updated = withActive(recents);
      if (updated !== recents) commit(updated);
    },
    setWaitingThread(next: WaitingThreadShortcut | null): void {
      if (waitingEqual(waiting, next)) return;
      waiting = next;
      if (recents !== null) publish(recents);
    },
    setArchivedThreadKeys(next: ReadonlySet<string>): void {
      if (setsEqual(archivedThreadKeys, next)) return;
      archivedThreadKeys = next;
      if (recents !== null) publish(recents);
    },
    retainEnvironments(next: ReadonlySet<string>): void {
      const previousWaiting = currentWaiting();
      savedEnvironmentIds = next;
      if (recents === null) return;
      const kept = recents.filter(isSaved);
      if (kept.length !== recents.length) commit(kept);
      else if (!waitingEqual(previousWaiting, currentWaiting())) publish(recents);
    },
    /** Publishes the current list again, for titles that follow the UI language. */
    republish(): void {
      if (recents !== null) publish(recents);
    },
  };
}

function waitingEqual(left: WaitingThreadShortcut | null, right: WaitingThreadShortcut | null) {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.environmentId === right.environmentId &&
      left.threadId === right.threadId &&
      left.title === right.title &&
      left.requestKind === right.requestKind)
  );
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function isSupportedShortcutPlatform(): boolean {
  return Platform.OS === "ios" || Platform.OS === "android";
}

let installedRecents: ReturnType<typeof createRecentThreadShortcuts> | null = null;

export function republishAppShortcuts(): void {
  installedRecents?.republish();
}

const activeThreadRefAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:app-shortcuts-active-thread-ref"),
);

const activeThreadShortcutAtom = Atom.make((get): RecentThreadShortcut | null => {
  const ref = get(activeThreadRefAtom);
  if (ref === null) return null;
  const title = get(environmentThreadShells.threadShellAtom(ref))?.title ?? "";
  return { environmentId: ref.environmentId, threadId: ref.threadId, title };
}).pipe(
  Atom.withEquality(
    (left: RecentThreadShortcut | null, right: RecentThreadShortcut | null) =>
      left === right ||
      (left !== null &&
        right !== null &&
        left.environmentId === right.environmentId &&
        left.threadId === right.threadId &&
        left.title === right.title),
  ),
);

const waitingThreadShortcutAtom = Atom.make((get): WaitingThreadShortcut | null =>
  selectWaitingThreadShortcut(get(environmentThreadShells.threadShellsAtom)),
).pipe(Atom.withEquality(waitingEqual));

const archivedThreadKeysAtom = Atom.make((get): ReadonlySet<string> => {
  const archived = new Set<string>();
  for (const thread of get(environmentThreadShells.threadShellsAtom)) {
    if (thread.archivedAt !== null) archived.add(`${thread.environmentId}:${thread.id}`);
  }
  return archived;
}).pipe(Atom.withEquality(setsEqual));

/** Wired to the root navigation container's state changes. */
export function recordAppShortcutNavigationState(state: NavigationState): void {
  if (!isSupportedShortcutPlatform()) return;
  const next = activeThreadRef(state);
  const current = appAtomRegistry.get(activeThreadRefAtom);
  if (next?.environmentId === current?.environmentId && next?.threadId === current?.threadId) {
    return;
  }
  appAtomRegistry.set(activeThreadRefAtom, next);
}

/**
 * App-lifetime quick actions. `navigate` must queue until navigation is ready:
 * a cold-start shortcut arrives as the launch action, and pushing it over the
 * initial Home route makes back return home instead of exiting the app.
 */
export function installAppShortcuts(navigate: (href: string) => void): () => void {
  let disposed = false;
  let initialNavigationSuperseded = false;

  const subscription = QuickActions.addListener((action) => {
    const href = shortcutHref(action);
    if (href !== null) {
      initialNavigationSuperseded = true;
      navigate(href);
    }
  });

  if (Platform.OS === "ios") {
    const initialFromModule = QuickActions.initial ? shortcutHref(QuickActions.initial) : null;
    // Consume the native scene-delegate buffer immediately after subscribing so warm quick
    // actions go exclusively through QuickActions.addListener.
    const pendingIosAction = consumePendingIosQuickAction().catch((error: unknown) => {
      console.warn("[app-shortcuts] failed to read pending iOS quick action", error);
      return null;
    });
    whenRootNavigationReady(() => {
      if (disposed) return;
      void pendingIosAction.then((action) => {
        const href = (action ? shortcutHref(action) : null) ?? initialFromModule;
        if (!disposed && !initialNavigationSuperseded && href !== null) {
          navigate(href);
        }
      });
    });
  } else {
    const initialHref = QuickActions.initial ? shortcutHref(QuickActions.initial) : null;
    if (initialHref !== null) {
      // Wait for root navigation readiness so Android's ReactContext has an attached currentActivity.
      whenRootNavigationReady(() => {
        if (disposed) return;
        void consumeAndroidLaunchIntent("shortcut")
          .then((shouldNavigate) => {
            if (!disposed && !initialNavigationSuperseded && shouldNavigate) {
              navigate(initialHref);
            }
          })
          .catch((error: unknown) => {
            console.warn("[app-shortcuts] failed to consume launch shortcut intent", error);
            if (!disposed && !initialNavigationSuperseded) navigate(initialHref);
          });
      });
    }
  }

  if (!isSupportedShortcutPlatform()) {
    return () => {
      disposed = true;
      subscription.remove();
    };
  }

  const platform = Platform.OS === "ios" ? "ios" : "android";
  let lastPublishedSignature: string | null = null;
  // Serialize native publishes so an older slow getMessages() resolution cannot overwrite a newer list.
  let publishQueue: Promise<unknown> = Promise.resolve();

  const recents = createRecentThreadShortcuts({
    load: loadRecentThreadShortcuts,
    save: saveRecentThreadShortcuts,
    publish: (list, waiting, archived) => {
      const nextPublish = publishQueue.then(async () => {
        if (disposed) return;
        const m = await getMessages();
        if (disposed) return;
        const actions = buildShortcutActions({
          waiting,
          recents: list,
          archivedThreadKeys: archived,
          platform,
          m,
        });
        const signature = shortcutActionsSignature(actions);
        if (signature === lastPublishedSignature) return;
        await QuickActions.setItems(actions);
        lastPublishedSignature = signature;
      });
      publishQueue = nextPublish.catch(() => undefined);
      return nextPublish;
    },
  });
  installedRecents = recents;
  const unsubscribeActive = appAtomRegistry.subscribe(
    activeThreadShortcutAtom,
    (active) => recents.recordActiveThread(active),
    { immediate: true },
  );
  const unsubscribeWaiting = appAtomRegistry.subscribe(
    waitingThreadShortcutAtom,
    (waiting) => recents.setWaitingThread(waiting),
    { immediate: true },
  );
  const unsubscribeArchived = appAtomRegistry.subscribe(
    archivedThreadKeysAtom,
    (archived) => recents.setArchivedThreadKeys(archived),
    { immediate: true },
  );
  const unsubscribeCatalog = appAtomRegistry.subscribe(
    environmentCatalog.catalogValueAtom,
    (catalog) => {
      if (catalog.isReady) recents.retainEnvironments(new Set(catalog.entries.keys()));
    },
    { immediate: true },
  );
  return () => {
    disposed = true;
    if (installedRecents === recents) installedRecents = null;
    subscription.remove();
    unsubscribeActive();
    unsubscribeWaiting();
    unsubscribeArchived();
    unsubscribeCatalog();
  };
}
