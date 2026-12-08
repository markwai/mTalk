import { MtalkConfigError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";

export const encodeJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));
export const configJson = (value: unknown) =>
  encodeJson(value).pipe(
    Effect.mapError(
      (cause) =>
        new MtalkConfigError({ code: "invalid", message: "Config must be a JSON value.", cause }),
    ),
  );
