import type { ProviderReplayTranscript } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

// Fixtures were recorded by upstream T3 Code: apply the rebrand to every recorded outbound string,
// so any frame where the product itself still says "T3 Code" fails the replay match.
function materializeIdentity(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("T3 Code", "mTalk");
  if (Array.isArray(value)) return value.map(materializeIdentity);
  if (!Predicate.isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, materializeIdentity(entry)]),
  );
}

// Recordings keep upstream's clientInfo and runtime notes; outbound comparisons use the fork's identity.
export function materializeReplayIdentity(
  transcript: ProviderReplayTranscript,
): ProviderReplayTranscript {
  return {
    ...transcript,
    entries: transcript.entries.map((entry) =>
      entry.type === "expect_outbound"
        ? { ...entry, frame: materializeIdentity(entry.frame) }
        : entry,
    ),
  };
}
