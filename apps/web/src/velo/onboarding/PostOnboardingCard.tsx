import { useAtomValue } from "@effect/atom-react";
import {
  AgentSessionSource,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { FolderSearchIcon, LaptopIcon, TerminalIcon, XIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { useDesktopCliCommand } from "../../components/settings/CliCommandSettingsRow";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useSidebarMobile } from "../../components/ui/sidebar";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  dismissPostOnboardingCard,
  readPostOnboardingCardState,
  resolvePostOnboardingItems,
  subscribePostOnboardingCard,
  type PostOnboardingItemId,
} from "./postOnboarding.logic";

const isImportSource = Schema.is(AgentSessionSource);

const NULL_IMPORT_SOURCE_ATOM = Atom.make(false);

const hasInstalledImportSourceAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const providers = get(serverEnvironment.providersValueAtom(environmentId));
    if (providers === null) return false;
    return providers.some(
      (provider) => provider.installed && provider.enabled && isImportSource(provider.driver),
    );
  }).pipe(Atom.withLabel(`mtalk-post-onboarding-import-source:${environmentId}`)),
);

function readPostOnboardingActive(): boolean {
  const state = readPostOnboardingCardState();
  return state.eligible && !state.dismissed;
}

export function PostOnboardingCard() {
  const active = useSyncExternalStore(
    subscribePostOnboardingCard,
    readPostOnboardingActive,
    () => false,
  );
  if (!active) return null;
  return <PostOnboardingCardBody />;
}

function PostOnboardingCardBody() {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hasInstalledImportSource = useAtomValue(
    primaryEnvironmentId === null
      ? NULL_IMPORT_SOURCE_ATOM
      : hasInstalledImportSourceAtom(primaryEnvironmentId),
  );
  const canOperateOrchestration = useEnvironmentScope(
    primaryEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const cli = useDesktopCliCommand();
  const cliPathSetupAvailable = Boolean(
    cli.state?.supported && cli.state.pathSetup && !cli.state.pathSetup.added,
  );

  const items = resolvePostOnboardingItems({
    environmentCount: environments.length,
    primaryEnvironmentId,
    hasInstalledImportSource,
    canOperateOrchestration,
    cliPathSetupAvailable,
  });

  if (items.length === 0) return null;

  const closeMobileSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };

  const handleItemClick = (item: PostOnboardingItemId) => {
    switch (item) {
      case "connect-mac":
        closeMobileSidebar();
        void navigate({ to: "/settings/connections" });
        return;
      case "import-projects":
        if (primaryEnvironmentId === null) return;
        closeMobileSidebar();
        void navigate({ to: "/welcome", hash: `projects:${primaryEnvironmentId}` });
        return;
      case "cli-path":
        cli.run("addToPath");
        return;
    }
  };

  return (
    <PostOnboardingCardView
      items={items}
      cliBusy={cli.busy}
      onSelect={handleItemClick}
      onDismiss={() => dismissPostOnboardingCard()}
    />
  );
}

export function PostOnboardingCardView({
  items,
  cliBusy,
  onSelect,
  onDismiss,
}: {
  readonly items: ReadonlyArray<PostOnboardingItemId>;
  readonly cliBusy: boolean;
  readonly onSelect: (item: PostOnboardingItemId) => void;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  if (items.length === 0) return null;

  return (
    <div
      data-testid="post-onboarding-card"
      className="mx-(--sidebar-row-content-inset) flex shrink-0 flex-col gap-0.5 rounded-lg bg-sidebar-control-surface p-2 text-2xs leading-4 text-sidebar-foreground"
    >
      <div className="flex items-center justify-between gap-1 px-1 pb-0.5">
        <span className="font-medium text-muted-foreground">
          <T>Optional setup</T>
        </span>
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={gt`Dismiss optional setup`}
              className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-70 outline-none hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={onDismiss}
            >
              <XIcon className="size-3.5 shrink-0" />
            </button>
          }
          label={gt`Dismiss`}
        />
      </div>
      {items.map((item) => {
        const disabled = item === "cli-path" && cliBusy;
        return (
          <button
            key={item}
            type="button"
            disabled={disabled}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left font-medium outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-60"
            onClick={() => onSelect(item)}
          >
            {item === "connect-mac" ? (
              <>
                <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">
                  <T>Connect another Mac</T>
                </span>
              </>
            ) : item === "import-projects" ? (
              <>
                <FolderSearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">
                  <T>Import past projects</T>
                </span>
              </>
            ) : (
              <>
                <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">
                  {cliBusy ? gt`Adding velo to PATH…` : gt`Add velo to PATH`}
                </span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}
