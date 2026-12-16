import { Atom } from "effect/reactivity";

// mTalk has no cloud account (no Clerk, no T3 Connect), so there is nothing to sign in to.
export const accountSheetPresentedAtom = Atom.make(false);

export function openAccount() {}

export function AccountSheetHost() {
  return null;
}

export function AccountRouteScreen() {
  return null;
}
