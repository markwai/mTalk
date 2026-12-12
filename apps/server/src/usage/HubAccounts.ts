import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  HubAccountsError,
  UsageLimitSourceConfig,
  settingsSecretLiteral,
  type HubAccount,
  type HubAccountCapabilities,
  type HubAccountsCommand,
  type HubAccountsInput,
  type HubAccountsResult,
  type HubAccountsSnapshot,
  type HubSignIn,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Settings from "../serverSettings.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import { cooldownEnd, hubAccountState } from "../mtalk/usage/hubAccountState.ts";
import { makeCliproxyApi, normalizedHubUrl, safeHubAccountError } from "./cliproxyApi.ts";

const credentialKey = (value: unknown) => JSON.stringify(value);
const changedMessage = "That account changed on the hub; the list is refreshed.";
const OAuthResponse = Schema.Struct({
  status: Schema.String,
  state: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  auth_id: Schema.optional(Schema.String),
  saved: Schema.optional(Schema.Boolean),
  adopted: Schema.optional(Schema.Boolean),
  adoption_error: Schema.optional(Schema.String),
  cancelled: Schema.optional(Schema.Boolean),
});
const decodeOAuth = Schema.decodeUnknownEffect(OAuthResponse);
const KNOWN_ADOPTION_ERRORS = new Set([
  "Credential saved to storage, but runtime did not adopt the new credential version",
  "Credential saved to storage, but was not registered in active runtime",
]);

type Files = Effect.Success<ReturnType<Effect.Success<typeof makeCliproxyApi>["accountFiles"]>>;
type Credential = Files["files"][number];
interface Pending {
  readonly signIn: HubSignIn;
  readonly guardUntil: number;
  readonly label: string;
  readonly state: string;
  readonly hubRevision: string;
  readonly hubUrl: string;
  readonly v8: boolean;
  readonly before: ReadonlyArray<Credential>;
  readonly target?: HubAccount | undefined;
  cancelling: boolean;
  timedOut: boolean;
}

export function validateHubCallback(raw: string, state: string): string | null {
  const url = URL.parse(raw.trim());
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.hash) {
    return "Paste the full address the browser ended on.";
  }
  if (url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state) {
    return "That address belongs to another sign-in attempt.";
  }
  if (url.searchParams.has("error"))
    return "The provider declined sign-in. Try the sign-in link again.";
  if (url.searchParams.getAll("code").length !== 1 || !url.searchParams.get("code")?.trim()) {
    return "That address has no sign-in code. Finish signing in first.";
  }
  return null;
}

export interface ProbedAccountCapability {
  readonly driver: "claudeAgent" | "codex";
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly capabilities: HubAccountCapabilities;
}

/** Shares usage refresh serialization so an older reading cannot overwrite a completed mutation. */
export const makeHubAccounts = Effect.fn("HubAccounts.make")(function* (options: {
  readonly api: Effect.Success<typeof makeCliproxyApi>;
  readonly lock: Semaphore.Semaphore;
  readonly changed: (id: UsageLimitSourceId, config: UsageLimitSourceConfig) => Effect.Effect<void>;
  readonly capabilitiesUpdated?: (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    capabilitiesByAccountId: ReadonlyMap<string, ProbedAccountCapability>,
  ) => Effect.Effect<void>;
}) {
  const api = options.api;
  const snapshots = new Map<UsageLimitSourceId, HubAccountsSnapshot>();
  const random = yield* SecureRandom.SecureRandom;
  const hubRevisions = new Map<string, { url: string; key: string; revision: string }>();
  const settings = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const pending = new Map<HubSignIn["provider"], Pending>();
  const droppedTargets = new Map<string, Pending>();
  const finished = new Map<string, { sourceId: UsageLimitSourceId; message: string; at: number }>();
  const now = Effect.map(DateTime.now, DateTime.toEpochMillis);
  const getHub = Effect.fn("HubAccounts.getHub")(function* (sourceId: UsageLimitSourceId) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => new HubAccountsError({ message: "Could not read hub settings." })),
    );
    const config = current.usageLimitSources[sourceId];
    if (!config || config.kind !== "cliproxy" || !config.enabled)
      return yield* new HubAccountsError({ message: "The hub source is missing or disabled." });
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config).pipe(
      Effect.mapError(
        () => new HubAccountsError({ message: "Could not read the hub's management key." }),
      ),
    );
    const managementKey = settingsSecretLiteral(resolved.managementKey);
    if (!managementKey)
      return yield* new HubAccountsError({ message: "No management key configured." });
    let version = hubRevisions.get(sourceId);
    if (!version || version.url !== config.url || version.key !== managementKey) {
      version = {
        url: config.url,
        key: managementKey,
        revision: yield* random.uuidV4().pipe(Effect.orDie),
      };
      hubRevisions.set(sourceId, version);
    }
    return { config, hub: { url: config.url, managementKey }, revision: version.revision };
  });
  const readFiles = Effect.fn("HubAccounts.readFiles")(function* (
    hub: Effect.Success<ReturnType<typeof getHub>>["hub"],
  ) {
    return yield* api
      .accountFiles(hub)
      .pipe(Effect.mapError((error) => new HubAccountsError({ message: error.detail })));
  });
  const credentialRevision = (account: Credential) =>
    credentialKey([
      account.id,
      account.name,
      account.auth_index,
      account.provider,
      account.email,
      account.id_token?.chatgpt_account_id,
      account.disabled ?? false,
    ]);
  const accountView = (
    hub: Effect.Success<ReturnType<typeof getHub>>["hub"],
    account: Credential,
    at: number,
  ): HubAccount => {
    const state = hubAccountState(account, at);
    const capabilities = api.cachedCapabilities(hub, account, at);
    const configurable =
      !account.runtime_only &&
      account.source === "file" &&
      !account.oauth_provider &&
      [
        "claude",
        "codex",
        "xai",
        "antigravity",
        "kimi",
        "kimi-ai",
        "devin",
        "meta",
        "copilot",
      ].includes(account.provider);
    const until = cooldownEnd(account.cooldowns);
    return {
      id: account.id,
      name: account.name ?? account.id,
      provider: account.provider,
      email: account.email,
      workspaceId: account.id_token?.chatgpt_account_id,
      plan: state?.plan,
      ...(state?.createdAt ? { createdAt: state.createdAt } : {}),
      disabled: account.disabled ?? false,
      configurable,
      ...(!configurable
        ? { readOnly: account.source === "config" ? ("config" as const) : ("unsupported" as const) }
        : {}),
      ...(until && Date.parse(until) > at ? { cooldownUntil: until } : {}),
      revision: credentialRevision(account),
      state: state
        ? {
            ...state,
            ...(capabilities ? { capabilities } : {}),
            statusMessage: undefined,
            errorText: undefined,
          }
        : undefined,
      ...(capabilities ? { capabilities } : {}),
      ...(account.status === "error" || (account.unavailable === true && !account.disabled)
        ? { error: "The hub reports an account error." }
        : {}),
    };
  };
  const snapshot = Effect.fn("HubAccounts.snapshot")(function* (
    sourceId: UsageLimitSourceId,
    hub: Effect.Success<ReturnType<typeof getHub>>,
    files: Files,
    showLinks = false,
  ): Effect.fn.Return<HubAccountsSnapshot> {
    const at = yield* now;
    const view: HubAccountsSnapshot = {
      sourceId,
      hubRevision: hub.revision,
      label: hub.config.label ?? new URL(hub.config.url).host,
      targetedRecovery: files.targetedRecovery,
      notice: [...finished.values()]
        .filter((entry) => entry.sourceId === sourceId && entry.at > at - 60_000)
        .at(-1)?.message,
      waitingElsewhere: [...pending.values()]
        .filter((entry) => entry.signIn.sourceId !== sourceId)
        .map((entry) => ({
          id: entry.signIn.id,
          sourceId: entry.signIn.sourceId,
          hubRevision: entry.hubRevision,
          provider: entry.signIn.provider,
          label: entry.label,
        })),
      accounts: files.files.map((account) => ({
        ...accountView(hub.hub, account, at),
        ...(files.files.some(
          (other) =>
            !!account.email?.trim() &&
            other.id !== account.id &&
            other.provider === account.provider &&
            other.email === account.email,
        )
          ? {
              tag:
                account.id_token?.chatgpt_account_id?.slice(0, 8) ??
                /^claude-([0-9a-f]{8})-/.exec(account.name ?? account.id)?.[1] ??
                account.id,
            }
          : {}),
      })),
      pending: [...pending.values()]
        .filter((entry) => entry.signIn.sourceId === sourceId)
        .map((entry) => ({
          ...entry.signIn,
          ...(!showLinks || entry.cancelling ? { url: undefined } : {}),
        })),
    };
    snapshots.set(sourceId, view);
    return view;
  });
  const assertHub = Effect.fn("HubAccounts.assertHub")(function* (
    sourceId: UsageLimitSourceId,
    revision: string,
  ) {
    const current = yield* getHub(sourceId);
    if (current.revision !== revision)
      return yield* new HubAccountsError({ message: changedMessage });
    return current;
  });
  const finish = Effect.fn("HubAccounts.finish")(function* (
    entry: Pending,
    response: typeof OAuthResponse.Type,
    cancelled: boolean,
  ) {
    const hub = yield* assertHub(entry.signIn.sourceId, entry.hubRevision);
    let files = yield* readFiles(hub.hub);
    const providerAccounts = files.files.filter(
      (account) => account.provider === entry.signIn.provider,
    );
    const id = response.auth_id ?? entry.target?.id;
    const account =
      id !== undefined
        ? providerAccounts.find((account) => account.id === id)
        : providerAccounts.find((account) => !entry.before.some((old) => old.id === account.id));
    const changed =
      !response.cancelled && (response.saved === true || (response.status === "ok" && !cancelled));
    let message =
      cancelled || response.cancelled
        ? entry.timedOut
          ? "The sign-in timed out; start again."
          : "Sign-in cancelled."
        : "Sign-in completed; an account already on this hub was refreshed.";
    if (changed && account) {
      if (entry.target?.disabled && account.disabled !== true) {
        if (
          account.provider !== entry.target.provider ||
          account.email !== entry.target.email ||
          account.id_token?.chatgpt_account_id !== entry.target.workspaceId
        )
          return yield* new HubAccountsError({ message: changedMessage });
        yield* api
          .setDisabled(hub.hub, account.name ?? account.id, true, files.v8)
          .pipe(Effect.mapError((error) => new HubAccountsError({ message: error.detail })));
        files = yield* readFiles(hub.hub);
      }
      const name = account.email ?? account.name ?? account.id;
      const existed = entry.before.some((old) => old.id === account.id);
      message = existed
        ? `${name} was already on this hub; its sign-in was refreshed`
        : `Added ${name}`;
      if (entry.target?.disabled) message += ". It stays off.";
    }
    if (!response.cancelled && response.saved && response.adopted === false)
      message = KNOWN_ADOPTION_ERRORS.has(response.adoption_error ?? "")
        ? `Saved, but the hub could not load it: ${safeHubAccountError({ error: response.adoption_error }, 200)}`
        : "Saved, but the hub could not load it.";
    else if (!response.saved && response.status === "error" && !cancelled)
      message = safeHubAccountError(response, 200);
    pending.delete(entry.signIn.provider);
    finished.set(entry.signIn.id, { sourceId: entry.signIn.sourceId, message, at: yield* now });
    yield* options.changed(entry.signIn.sourceId, hub.config);
    return message;
  });
  const dropLocally = Effect.fn("HubAccounts.dropLocally")(function* (entry: Pending) {
    pending.delete(entry.signIn.provider);
    if (entry.target) droppedTargets.set(entry.signIn.id, entry);
    const message = "Cancelled in mTalk; the hub's own sign-in will time out.";
    finished.set(entry.signIn.id, { sourceId: entry.signIn.sourceId, message, at: yield* now });
    return message;
  });
  const poll = Effect.fn("HubAccounts.signInStatus")(function* (
    entry: Pending,
    cancel = false,
    localCancel = false,
  ) {
    if (cancel && Date.parse(entry.signIn.expiresAt) <= (yield* now)) entry.timedOut = true;
    const answered = yield* Effect.gen(function* () {
      const hub = yield* assertHub(entry.signIn.sourceId, entry.hubRevision);
      const response = yield* api.signInStatus(hub.hub, entry.state, entry.v8).pipe(
        Effect.flatMap(decodeOAuth),
        Effect.mapError(
          (error) =>
            new HubAccountsError({
              message:
                "detail" in error
                  ? error.detail
                  : "The hub returned an unexpected sign-in response.",
            }),
        ),
      );
      return { hub, response };
    }).pipe(Effect.result);
    if (answered._tag === "Failure")
      return yield* localCancel ? dropLocally(entry) : Effect.fail(answered.failure);
    const { hub, response } = answered.success;
    if (response.status === "wait") {
      if (cancel && !entry.cancelling) {
        // Cancel can lose to a save already in progress; keep observing that save to its outcome.
        const cancelled = yield* api.cancelSignIn(hub.hub, entry.state, entry.v8).pipe(
          Effect.flatMap(decodeOAuth),
          Effect.mapError(
            () => new HubAccountsError({ message: "The hub could not cancel the sign-in." }),
          ),
          Effect.result,
        );
        if (cancelled._tag === "Failure")
          return yield* localCancel ? dropLocally(entry) : Effect.fail(cancelled.failure);
        entry.cancelling = true;
        if (cancelled.success.cancelled) return yield* finish(entry, cancelled.success, true);
      }
      return undefined;
    }
    return yield* finish(
      entry,
      response,
      entry.cancelling && response.error === "unknown or expired state",
    );
  });
  const list = Effect.fn("HubAccounts.list")(function* ({ sourceId }: HubAccountsInput) {
    const hub = yield* getHub(sourceId);
    return yield* snapshot(sourceId, hub, yield* readFiles(hub.hub));
  });
  const command = Effect.fn("HubAccounts.command")(
    function* (input: HubAccountsCommand): Effect.fn.Return<HubAccountsResult, HubAccountsError> {
      if ("sessionId" in input && input.action !== "callback") {
        const entry = [...pending.values()].find(
          (entry) =>
            entry.signIn.id === input.sessionId && entry.signIn.sourceId === input.sourceId,
        );
        let message =
          finished.get(input.sessionId)?.sourceId === input.sourceId
            ? finished.get(input.sessionId)?.message
            : undefined;
        if (entry) {
          message = yield* poll(
            entry,
            input.action === "cancel" || Date.parse(entry.signIn.expiresAt) <= (yield* now),
            input.action === "cancel",
          );
        }
        const fresh = yield* getHub(input.sourceId).pipe(
          Effect.flatMap((hub) =>
            readFiles(hub.hub).pipe(
              Effect.flatMap((files) => snapshot(input.sourceId, hub, files, true)),
            ),
          ),
          Effect.result,
        );
        if (fresh._tag === "Success")
          return { snapshot: fresh.success, ...(message ? { message } : {}) };
        if (input.action !== "cancel") return yield* fresh.failure;
        const previous = snapshots.get(input.sourceId);
        if (!previous) return yield* fresh.failure;
        return {
          snapshot: {
            ...previous,
            pending: [...pending.values()]
              .filter((entry) => entry.signIn.sourceId === input.sourceId)
              .map((entry) => ({ ...entry.signIn, url: undefined })),
            notice: message,
          },
          ...(message ? { message } : {}),
        };
      }
      const hub = yield* assertHub(input.sourceId, input.hubRevision);
      const files = yield* readFiles(hub.hub);
      let message: string | undefined;
      if (input.action === "start") {
        const active = pending.get(input.provider);
        if (active)
          return yield* new HubAccountsError({
            message: `A ${input.provider === "claude" ? "Claude" : "Codex"} sign-in is already waiting on this Mac. Finish or cancel it first.`,
          });
        const target = input.target;
        const actual =
          target &&
          files.files.find(
            (account) =>
              account.id === target.id && credentialRevision(account) === target.revision,
          );
        if (
          target &&
          (!actual ||
            !files.targetedRecovery ||
            !accountView(hub.hub, actual, yield* now).configurable ||
            actual.provider !== input.provider)
        )
          return yield* new HubAccountsError({ message: changedMessage });
        yield* assertHub(input.sourceId, input.hubRevision);
        const webui = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(hub.hub.url).hostname);
        const started = yield* api
          .startSignIn(hub.hub, input.provider, !!actual, webui, actual?.name ?? actual?.id)
          .pipe(
            Effect.flatMap(decodeOAuth),
            Effect.mapError(
              (error) =>
                new HubAccountsError({
                  message:
                    "detail" in error &&
                    error.detail === "Another sign-in is using the callback port."
                      ? `Another sign-in is using port ${input.provider === "claude" ? 54545 : 1455} on this Mac. Finish or cancel it, then try again.`
                      : "detail" in error
                        ? error.detail
                        : "The hub returned an unexpected sign-in response.",
                }),
            ),
          );
        const url = URL.parse(started.url ?? "");
        if (!started.state || !url || url.protocol !== "https:" || url.username || url.password)
          return yield* new HubAccountsError({ message: safeHubAccountError(started, 200) });
        const startedAt = yield* now;
        pending.set(input.provider, {
          signIn: {
            id: yield* random.uuidV4().pipe(Effect.orDie),
            provider: input.provider,
            sourceId: input.sourceId,
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(startedAt + 295_000)),
            url: url.toString(),
            ...(target ? { targetId: target.id } : {}),
            ...(input.provider === "codex" && !target && input.fleetRef
              ? { fleetRef: input.fleetRef }
              : {}),
          },
          // The hub waits five minutes and a callback save can still be in flight afterward.
          guardUntil: startedAt + 360_000,
          label: hub.config.label ?? new URL(hub.config.url).host,
          state: started.state,
          hubRevision: hub.revision,
          hubUrl: normalizedHubUrl(hub.hub.url),
          v8: !!actual,
          before: files.files.filter((account) => account.provider === input.provider),
          target: actual ? accountView(hub.hub, actual, yield* now) : undefined,
          cancelling: false,
          timedOut: false,
        });
      } else if ("sessionId" in input) {
        const entry = [...pending.values()].find(
          (entry) =>
            entry.signIn.id === input.sessionId && entry.signIn.sourceId === input.sourceId,
        );
        if (!entry) {
          const completed = finished.get(input.sessionId);
          if (!completed || completed.sourceId !== input.sourceId)
            return yield* new HubAccountsError({
              message: "The sign-in is no longer waiting; start again.",
            });
          message = completed.message;
        } else {
          let submitted = false;
          if (input.action === "callback") {
            message = yield* poll(entry);
            if (!pending.has(entry.signIn.provider))
              return {
                snapshot: yield* snapshot(input.sourceId, hub, yield* readFiles(hub.hub), true),
                ...(message ? { message } : {}),
              };
            if (
              entry.target &&
              !files.files.some(
                (account) =>
                  account.id === entry.target!.id &&
                  credentialRevision(account) === entry.target!.revision,
              )
            )
              return yield* new HubAccountsError({ message: changedMessage });
            const invalid = validateHubCallback(input.redirectUrl, entry.state);
            if (invalid) return yield* new HubAccountsError({ message: invalid });
            if (!entry.cancelling) {
              yield* assertHub(input.sourceId, input.hubRevision);
              yield* api
                .submitCallback(hub.hub, entry.signIn.provider, input.redirectUrl.trim(), entry.v8)
                .pipe(Effect.mapError((error) => new HubAccountsError({ message: error.detail })));
              submitted = true;
            }
          }
          message = yield* poll(entry, Date.parse(entry.signIn.expiresAt) <= (yield* now));
          if (!message && submitted) message = "Finishing sign-in…";
        }
      } else if (input.action === "probeCapabilities") {
        const targets = files.files.filter(
          (account) =>
            !account.disabled &&
            (account.provider === "codex" || account.provider === "claude") &&
            (input.provider === undefined || account.provider === input.provider) &&
            (input.accountId === undefined || account.id === input.accountId),
        );
        const results = yield* Effect.forEach(
          targets,
          (account) =>
            api
              .probeCapabilities(hub.hub, account, { force: true })
              .pipe(Effect.map((capabilities) => ({ account, capabilities }))),
          { concurrency: 4 },
        );
        const updated = new Map<string, ProbedAccountCapability>();
        for (const entry of results) {
          if (entry.capabilities) {
            const state = hubAccountState(entry.account, yield* now);
            updated.set(entry.account.id, {
              driver: entry.account.provider === "claude" ? "claudeAgent" : "codex",
              email: entry.account.email,
              workspaceId: entry.account.id_token?.chatgpt_account_id,
              createdAt: state?.createdAt,
              capabilities: entry.capabilities,
            });
          }
        }
        const checked = updated.size;
        const failed = targets.length - checked;
        if (checked > 0 && options.capabilitiesUpdated) {
          yield* options.capabilitiesUpdated(input.sourceId, hub.config, updated);
        }
        const probeMessage =
          targets.length === 0
            ? "No active Codex or Claude accounts to check."
            : checked === 0
              ? failed === 1
                ? "Could not check features for 1 account."
                : `Could not check features for ${failed} accounts.`
              : failed > 0
                ? `Checked features for ${checked} of ${targets.length} accounts (${failed} failed).`
                : checked === 1
                  ? "Checked features for 1 account."
                  : `Checked features for ${checked} accounts.`;
        return {
          snapshot: yield* snapshot(input.sourceId, hub, files, true),
          message: probeMessage,
          probeSummary: { checked, failed },
        };
      } else {
        const at = yield* now;
        const account = files.files.find(
          (account) =>
            account.id === input.accountId && credentialRevision(account) === input.revision,
        );
        if (!account || !accountView(hub.hub, account, yield* now).configurable)
          return yield* new HubAccountsError({ message: changedMessage });
        if (input.action === "remove" || input.action === "setDisabled") {
          const targetsAccount = (entry: Pending) =>
            entry.hubUrl === normalizedHubUrl(hub.hub.url) && entry.target?.id === account.id;
          if ([...pending.values()].some(targetsAccount))
            return yield* new HubAccountsError({
              message: "Cancel the waiting sign-in for this account first.",
            });
          const guardUntil = Math.max(
            ...[...droppedTargets.values()].filter(targetsAccount).map((entry) => entry.guardUntil),
          );
          if (guardUntil > at) {
            const retryAfterSeconds = Math.ceil((guardUntil - at) / 1000);
            return yield* new HubAccountsError({
              message: `Wait for the cancelled sign-in for this account to time out (about ${Math.ceil(retryAfterSeconds / 60)} min).`,
              retryAfterSeconds,
            });
          }
        }
        yield* assertHub(input.sourceId, input.hubRevision);
        yield* (
          input.action === "setDisabled"
            ? api.setDisabled(hub.hub, account.name ?? account.id, input.disabled, files.v8)
            : input.action === "remove"
              ? api.remove(hub.hub, account.name ?? account.id, files.v8)
              : api.clearCooldown(hub.hub, account.auth_index, files.v8)
        ).pipe(Effect.mapError((error) => new HubAccountsError({ message: error.detail })));
        yield* options.changed(input.sourceId, hub.config);
      }
      return {
        snapshot: yield* snapshot(input.sourceId, hub, yield* readFiles(hub.hub), true),
        ...(message ? { message } : {}),
      };
    },
    Effect.uninterruptible,
    options.lock.withPermits(1),
  );
  const sweep = Effect.gen(function* () {
    for (const entry of pending.values()) {
      const expired = Date.parse(entry.signIn.expiresAt) <= (yield* now);
      yield* poll(entry, expired).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            // A hub that is briefly unreachable may still hold the session; keep waiting until expiry.
            if (!expired) return;
            pending.delete(entry.signIn.provider);
            if (entry.target) droppedTargets.set(entry.signIn.id, entry);
            finished.set(entry.signIn.id, {
              sourceId: entry.signIn.sourceId,
              message: error.message,
              at: yield* now,
            });
          }),
        ),
      );
    }
    const at = yield* now;
    for (const [id, entry] of droppedTargets) if (entry.guardUntil <= at) droppedTargets.delete(id);
    for (const [id, result] of finished) if (result.at < at - 600_000) finished.delete(id);
  });
  yield* Effect.forever(
    Effect.sleep("2 seconds").pipe(
      Effect.andThen(
        Effect.suspend(() =>
          pending.size || finished.size ? sweep.pipe(options.lock.withPermits(1)) : Effect.void,
        ),
      ),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);
  return { list, command };
});
