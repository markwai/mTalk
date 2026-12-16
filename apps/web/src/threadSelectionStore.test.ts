import { ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useThreadSelectionStore } from "./threadSelectionStore";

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

    it("does not reselect a thread that Cmd-click deselected", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_E, THREAD_A);
      store.toggleThread(THREAD_E, THREAD_A);

      store.rangeSelectTo(THREAD_C, ORDERED, THREAD_A);

      expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual([
        THREAD_A,
        THREAD_C,
      ]);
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
