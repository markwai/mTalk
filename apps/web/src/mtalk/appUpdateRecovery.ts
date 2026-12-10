import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { SavedMtalkAppUpdate } from "./appUpdateRunner";

export const MTALK_APP_UPDATE_RESULT_KEY = "mtalk:app-update-result:v1";
const MAX_AGE_MS = 60 * 60_000;
const SavedResult = Schema.Struct({
  savedAt: Schema.Number,
  target: Schema.Struct({
    environmentId: EnvironmentId,
    label: Schema.String,
    tag: Schema.String,
    local: Schema.Boolean,
  }),
  failures: Schema.Array(
    Schema.Struct({ environmentId: EnvironmentId, label: Schema.String, message: Schema.String }),
  ),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(SavedResult));

export function createMtalkAppUpdateStorage(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  now: () => number,
) {
  const clear = () => {
    try {
      storage.removeItem(MTALK_APP_UPDATE_RESULT_KEY);
    } catch {}
  };
  return {
    clear,
    save: (record: SavedMtalkAppUpdate) => {
      try {
        storage.setItem(MTALK_APP_UPDATE_RESULT_KEY, JSON.stringify(record));
      } catch {}
    },
    take: (): SavedMtalkAppUpdate | null => {
      try {
        const raw = storage.getItem(MTALK_APP_UPDATE_RESULT_KEY);
        if (raw === null) return null;
        clear();
        return Option.getOrNull(
          Option.filter(
            decode(raw),
            (saved) => saved.savedAt <= now() && now() - saved.savedAt < MAX_AGE_MS,
          ),
        );
      } catch {
        return null;
      }
    },
  };
}
