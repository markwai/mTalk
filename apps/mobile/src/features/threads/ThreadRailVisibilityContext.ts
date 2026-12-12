import { createContext } from "react";

export const ThreadRailVisibilityContext = createContext<{
  readonly hidden: boolean;
  readonly setHidden: (hidden: boolean) => void;
} | null>(null);
