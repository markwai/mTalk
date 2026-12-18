export const POST_ONBOARDING_STORAGE_KEY = "velo.onboarding.postCard.v1";

const POST_ONBOARDING_CHANGE_EVENT = "velo:post-onboarding-card-change";

export type PostOnboardingItemId = "connect-mac" | "import-projects" | "cli-path";

export type VeloWelcomeMode = "firstRun" | "agentsOnly";

export interface PostOnboardingCardState {
  readonly eligible: boolean;
  readonly dismissed: boolean;
}

const DEFAULT_STATE: PostOnboardingCardState = {
  eligible: false,
  dismissed: false,
};

function defaultStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readPostOnboardingCardState(
  storage: Storage | null = defaultStorage(),
): PostOnboardingCardState {
  if (storage === null) return DEFAULT_STATE;
  try {
    const raw = storage.getItem(POST_ONBOARDING_STORAGE_KEY);
    if (raw === null) return DEFAULT_STATE;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_STATE;
    const record = parsed as Record<string, unknown>;
    return {
      eligible: record.eligible === true,
      dismissed: record.dismissed === true,
    };
  } catch {
    return DEFAULT_STATE;
  }
}

function writePostOnboardingCardState(
  next: PostOnboardingCardState,
  storage: Storage | null = defaultStorage(),
): void {
  if (storage === null) return;
  try {
    storage.setItem(POST_ONBOARDING_STORAGE_KEY, JSON.stringify(next));
  } catch {
    return;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(POST_ONBOARDING_CHANGE_EVENT));
  }
}

export function markPostOnboardingCardEligible(storage: Storage | null = defaultStorage()): void {
  const current = readPostOnboardingCardState(storage);
  if (current.dismissed || current.eligible) return;
  writePostOnboardingCardState({ eligible: true, dismissed: false }, storage);
}

export function dismissPostOnboardingCard(storage: Storage | null = defaultStorage()): void {
  const current = readPostOnboardingCardState(storage);
  if (current.dismissed) return;
  writePostOnboardingCardState({ ...current, dismissed: true }, storage);
}

export function subscribePostOnboardingCard(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === POST_ONBOARDING_STORAGE_KEY) {
      listener();
    }
  };
  window.addEventListener(POST_ONBOARDING_CHANGE_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(POST_ONBOARDING_CHANGE_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function shouldAutoSkipFirstRunWelcome(input: {
  readonly veloMode: VeloWelcomeMode | undefined;
  readonly allowAutoSkip: boolean;
  readonly userInteracted: boolean;
  readonly readyCount: number;
  readonly autoSkipAttempted: boolean;
}): boolean {
  return (
    input.veloMode === "firstRun" &&
    input.allowAutoSkip &&
    !input.userInteracted &&
    !input.autoSkipAttempted &&
    input.readyCount > 0
  );
}

export function resolvePostOnboardingItems(input: {
  readonly environmentCount: number;
  readonly primaryEnvironmentId: string | null;
  readonly hasInstalledImportSource: boolean;
  readonly canOperateOrchestration: boolean;
  readonly cliPathSetupAvailable: boolean;
}): ReadonlyArray<PostOnboardingItemId> {
  const items: PostOnboardingItemId[] = [];
  if (input.environmentCount <= 1) {
    items.push("connect-mac");
  }
  if (
    input.primaryEnvironmentId !== null &&
    input.hasInstalledImportSource &&
    input.canOperateOrchestration
  ) {
    items.push("import-projects");
  }
  if (input.cliPathSetupAvailable) {
    items.push("cli-path");
  }
  return items;
}
