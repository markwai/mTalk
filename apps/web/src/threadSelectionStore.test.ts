import { ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "./threadSelectionStore";

const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const THREAD_C = ThreadId.make("thread-c");
const THREAD_D = ThreadId.make("thread-d");
const THREAD_E = ThreadId.make("thread-e");

const ORDERED = [THREAD_A, THREAD_B, THREAD_C, THREAD_D, THREAD_E] as const;

describe("threadSelectionStore", () => {
  beforeEach(() => {
    useThreadSelectionStore.getState().clearSelection();
  });

  describe("bulk deletion cleanup", () => {
    it("clears missing selection rows and completed deletions while retaining a failed thread", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_A);
      store.toggleThread(THREAD_B);
      store.toggleThread(THREAD_C);
      const selected = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const existingThreads = new Set([THREAD_A, THREAD_B]);
      store.removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selected, new Set([THREAD_A]), (key) =>
          existingThreads.has(ThreadId.make(key)),
        ),
      );

      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([THREAD_B]);
      expect(useThreadSelectionStore.getState().anchorThreadKey).toBeNull();
    });

    it("keeps unprocessed and hidden live threads and selections added while deletion was pending", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_A);
      store.toggleThread(THREAD_B);
      store.toggleThread(THREAD_C);
      const selected = [...useThreadSelectionStore.getState().selectedThreadKeys];
      store.toggleThread(THREAD_D);
      store.removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selected, new Set([THREAD_A]), () => true),
      );

      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([
        THREAD_B,
        THREAD_C,
        THREAD_D,
      ]);
      expect(useThreadSelectionStore.getState().anchorThreadKey).toBe(THREAD_D);
    });
  });

  describe("explicit selection", () => {
    it("includes the open thread when modifier selection starts outside Select mode", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_C, THREAD_A);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([
        THREAD_A,
        THREAD_C,
      ]);
      store.clearSelection();
      store.rangeSelectTo(THREAD_C, ORDERED, THREAD_A);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([
        THREAD_A,
        THREAD_B,
        THREAD_C,
      ]);
    });

    it("starts with only the clicked thread and uses that as the range anchor", () => {
      const store = useThreadSelectionStore.getState();
      store.beginSelection();
      store.toggleThread(THREAD_C, THREAD_A);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([THREAD_C]);
      store.rangeSelectTo(THREAD_E, ORDERED, THREAD_A);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([
        THREAD_C,
        THREAD_D,
        THREAD_E,
      ]);
      expect(useThreadSelectionStore.getState().selecting).toBe(true);
      store.clearSelection();
      store.beginSelection();
      store.rangeSelectTo(THREAD_C, ORDERED, THREAD_A);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([THREAD_C]);
    });
    it("starts Select empty and Done clears even an empty mode", () => {
      const store = useThreadSelectionStore.getState();
      store.beginSelection();
      expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0);
      expect(useThreadSelectionStore.getState().selecting).toBe(true);
      store.clearSelection();
      expect(useThreadSelectionStore.getState().selecting).toBe(false);
    });
  });

  describe("rangeSelectTo", () => {
    it("keeps anchor stable across multiple range selects", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_B);
      store.rangeSelectTo(THREAD_D, ORDERED);
      store.rangeSelectTo(THREAD_E, ORDERED);

      const state = useThreadSelectionStore.getState();
      expect(state.anchorThreadKey).toBe(THREAD_B);
      expect(state.selectedThreadKeys.has(THREAD_B)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_C)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_D)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_E)).toBe(true);
    });

    it("falls back to toggle when anchor is not in the ordered list", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_A);
      store.rangeSelectTo(THREAD_C, [THREAD_B, THREAD_C, THREAD_D]);

      const state = useThreadSelectionStore.getState();
      expect(state.selectedThreadKeys.has(THREAD_C)).toBe(true);
      expect(state.anchorThreadKey).toBe(THREAD_C);
    });

    it("preserves previously selected threads outside the range", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_A);
      store.toggleThread(THREAD_B);

      store.rangeSelectTo(THREAD_D, ORDERED);

      const state = useThreadSelectionStore.getState();
      expect(state.selectedThreadKeys.has(THREAD_A)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_B)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_C)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_D)).toBe(true);
      expect(state.selectedThreadKeys.size).toBe(4);
    });
  });
});

it("modifier selection leaves explicit mode off and clears the anchor when the last selected row is removed", () => {
  const store = useThreadSelectionStore.getState();
  store.clearSelection();
  store.toggleThread("clicked", "open");
  expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual(["open", "clicked"]);
  expect(useThreadSelectionStore.getState().selecting).toBe(false);
  store.toggleThread("clicked");
  store.toggleThread("open");
  expect(useThreadSelectionStore.getState()).toMatchObject({
    selecting: false,
    anchorThreadKey: null,
  });
  store.beginSelection();
  store.toggleThread("clicked", "open");
  store.toggleThread("clicked");
  expect(useThreadSelectionStore.getState()).toMatchObject({
    selecting: false,
    anchorThreadKey: null,
  });
});
