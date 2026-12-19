// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem.open lacks O_NOFOLLOW and O_NONBLOCK. Verify the open descriptor before reading any bytes.
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";

export const makeUsageKeyReader = Effect.gen(function* () {
  const uid = yield* HostProcess.UserId;
  return Effect.fn("UsageKeyFile.read")(function* (path: string) {
    if (uid === undefined || !path.startsWith("/") || !NodeFS.constants.O_NOFOLLOW) return "";
    return yield* Effect.tryPromise({
      try: async () => {
        const file = await NodeFS.promises.open(
          path,
          NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
        );
        try {
          const stat = await file.stat();
          if (
            !stat.isFile() ||
            stat.uid !== uid ||
            (stat.mode & 0o7777) !== 0o600 ||
            stat.size > 8192 ||
            !stat.size
          )
            return "";
          const buffer = new Uint8Array(stat.size + 1);
          const { bytesRead } = await file.read(buffer);
          if (bytesRead !== stat.size) return "";
          const key = new TextDecoder("utf-8", { fatal: true })
            .decode(buffer.subarray(0, bytesRead))
            .trim();
          return /^[!-~]+$/.test(key) ? key : "";
        } finally {
          await file.close();
        }
      },
      catch: () => "unreadable" as const,
    }).pipe(Effect.orElseSucceed(() => ""));
  });
});
