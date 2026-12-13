import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom, saveMobilePreferences } from "../state/preferences";
import { useAtomCommand } from "../state/use-atom-command";

export function useFoldedDuoThreadFitToScreen(): boolean {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return (
    AsyncResult.isSuccess(preferences) && preferences.value.foldedDuoThreadFitToScreen === true
  );
}

export function useToggleFoldedDuoThreadFitToScreen() {
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  return () => {
    void savePreferences({
      transform: (current) => ({
        foldedDuoThreadFitToScreen: current.foldedDuoThreadFitToScreen !== true,
      }),
    });
  };
}
