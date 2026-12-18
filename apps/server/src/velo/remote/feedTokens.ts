// oxlint-disable-next-line effecttsgo/node-builtin-import -- Random tokens and hashing for fleet feed credentials.
import * as NodeCrypto from "node:crypto";

const FEED_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_LIVE_TOKENS = 32;

const hash = (token: string) => NodeCrypto.createHash("sha256").update(token).digest("hex");

/**
 * Read-only fleet feed credentials. They live only in memory and only the read-only fleet routes
 * check them, so every other route, RPC and WebSocket rejects them as unknown tokens. After
 * a restart the search host gets a 401 and asks for a new one through the GitHub exchange.
 */
export class FeedTokenStore {
  readonly #tokens = new Map<
    string,
    { readonly expiresAtMs: number; readonly generation: number }
  >();
  #revocationEpoch: number | null = null;

  issue(nowMs: number, generation = 0): { readonly token: string; readonly expiresAtMs: number } {
    this.#prune(nowMs);
    while (this.#tokens.size >= MAX_LIVE_TOKENS) {
      const oldest = this.#tokens.keys().next().value;
      if (oldest === undefined) break;
      this.#tokens.delete(oldest);
    }
    const token = `mtalk-feed-${NodeCrypto.randomBytes(32).toString("base64url")}`;
    const expiresAtMs = nowMs + FEED_TOKEN_TTL_MS;
    this.#tokens.set(hash(token), { expiresAtMs, generation });
    return { token, expiresAtMs };
  }

  verify(token: string, nowMs: number, generation?: number): boolean {
    const key = hash(token);
    const entry = this.#tokens.get(key);
    if (entry === undefined) return false;
    if (
      entry.expiresAtMs <= nowMs ||
      (generation !== undefined && entry.generation !== generation)
    ) {
      this.#tokens.delete(key);
      return false;
    }
    return true;
  }

  clear(): void {
    this.#tokens.clear();
  }

  /** Forgets every token once "revoke all others" has run since the last call; true if it did. */
  observeRevocations(count: number): boolean {
    const revoked = this.#revocationEpoch !== null && this.#revocationEpoch !== count;
    if (revoked) this.clear();
    this.#revocationEpoch = count;
    return revoked;
  }

  #prune(nowMs: number) {
    for (const [key, entry] of this.#tokens) {
      if (entry.expiresAtMs <= nowMs) this.#tokens.delete(key);
    }
  }
}
