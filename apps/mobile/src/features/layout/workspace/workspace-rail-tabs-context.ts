import { createContext, type ReactNode } from "react";

/**
 * Provided by the workspace shell around a full-page tab whose own `AppBar` owns the header
 * (such as Usage), so `AppBar` can place the tab pill in the upper folded-Duo rail and move page
 * actions to the lower rail without leaking device checks into feature screens.
 */
export const WorkspaceRailTabsContext = createContext<{
  readonly foldedRail: boolean;
  readonly tabs: ReactNode;
} | null>(null);
