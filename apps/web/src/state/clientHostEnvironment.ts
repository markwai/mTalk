import type { ConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { environmentCatalog } from "../connection/catalog";
import { isLoopbackHostname } from "../environments/primary/target";
import { hostEnvironmentIdAtom } from "./primaryEnvironment";

export function isClientHostEnvironment(
  environmentId: EnvironmentId,
  hostEnvironmentId: string | null,
  target: ConnectionTarget | null,
  isDesktopRenderer: boolean,
): boolean {
  if (isDesktopRenderer && environmentId === hostEnvironmentId) return true;
  if (target?._tag !== "PrimaryConnectionTarget") return false;
  if (isDesktopRenderer) return true;
  try {
    return isLoopbackHostname(new URL(target.httpBaseUrl).hostname);
  } catch {
    return false;
  }
}

export function createClientHostEnvironmentAtoms(input: {
  readonly catalogValueAtom:
    | Atom.Atom<{
        readonly entries: ReadonlyMap<EnvironmentId, { readonly target: ConnectionTarget }>;
      }>
    | undefined;
  readonly hostEnvironmentIdAtom: Atom.Atom<string | null>;
  readonly isDesktopRenderer: () => boolean;
}) {
  const hasMultipleEnvironmentsAtom = Atom.make((get) =>
    input.catalogValueAtom ? get(input.catalogValueAtom).entries.size > 1 : false,
  ).pipe(Atom.withLabel("web-has-multiple-environments"));

  const clientHostEnvironmentAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get) => {
      if (environmentId === null) return false;
      const target = input.catalogValueAtom
        ? (get(input.catalogValueAtom).entries.get(environmentId)?.target ?? null)
        : null;
      return isClientHostEnvironment(
        environmentId,
        get(input.hostEnvironmentIdAtom),
        target,
        input.isDesktopRenderer(),
      );
    }),
  );

  const showClientHostHereBadgeAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get) => {
      if (environmentId === null) return false;
      if (!get(hasMultipleEnvironmentsAtom)) return false;
      return get(clientHostEnvironmentAtom(environmentId));
    }),
  );

  return {
    hasMultipleEnvironmentsAtom,
    clientHostEnvironmentAtom,
    showClientHostHereBadgeAtom,
  };
}

const defaultClientHostEnvironmentAtoms = createClientHostEnvironmentAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  hostEnvironmentIdAtom,
  isDesktopRenderer: () => window.desktopBridge !== undefined,
});

export const hasMultipleEnvironmentsAtom =
  defaultClientHostEnvironmentAtoms.hasMultipleEnvironmentsAtom;
export const clientHostEnvironmentAtom =
  defaultClientHostEnvironmentAtoms.clientHostEnvironmentAtom;
export const showClientHostHereBadgeAtom =
  defaultClientHostEnvironmentAtoms.showClientHostHereBadgeAtom;

/** Whether the environment runs on the machine this client is on. */
export function useIsClientHostEnvironment(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(clientHostEnvironmentAtom(environmentId));
}
