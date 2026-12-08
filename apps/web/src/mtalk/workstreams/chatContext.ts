import { createContext, useContext } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";
export const WorkstreamThreadOpenContext = createContext<
  ((thread: ScopedThreadRef) => void) | null
>(null);
export function useWorkstreamThreadOpen() {
  return useContext(WorkstreamThreadOpenContext);
}

export const WorkstreamFullThreadContext = createContext<(() => void) | null>(null);
export function useWorkstreamFullThreadOpen() {
  return useContext(WorkstreamFullThreadContext);
}
