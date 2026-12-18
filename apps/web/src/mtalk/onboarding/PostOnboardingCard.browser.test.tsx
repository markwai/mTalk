import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { PostOnboardingCardView } from "./PostOnboardingCard";
import type { PostOnboardingItemId } from "./postOnboarding.logic";

describe("PostOnboardingCardView", () => {
  it("renders applicable items, forwards clicks, and supports one-click dismissal", async () => {
    const selected: PostOnboardingItemId[] = [];
    const onDismiss = vi.fn();

    await using screen = await render(
      <PostOnboardingCardView
        items={["connect-mac", "import-projects", "cli-path"]}
        cliBusy={false}
        onSelect={(item) => selected.push(item)}
        onDismiss={onDismiss}
      />,
    );

    await expect.element(screen.getByText("Optional setup")).toBeVisible();
    await screen.getByRole("button", { name: "Connect another Mac" }).click();
    await screen.getByRole("button", { name: "Import past projects" }).click();
    await screen.getByRole("button", { name: "Add velo to PATH" }).click();
    await screen.getByRole("button", { name: "Dismiss optional setup" }).click();

    expect(selected).toEqual(["connect-mac", "import-projects", "cli-path"]);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("disables the PATH row while busy and hides completely when no items apply", async () => {
    await using screen = await render(
      <PostOnboardingCardView
        items={["cli-path"]}
        cliBusy
        onSelect={() => undefined}
        onDismiss={() => undefined}
      />,
    );

    await expect
      .element(screen.getByRole("button", { name: "Adding velo to PATH…" }))
      .toBeDisabled();

    await screen.rerender(
      <PostOnboardingCardView
        items={[]}
        cliBusy={false}
        onSelect={() => undefined}
        onDismiss={() => undefined}
      />,
    );

    expect(screen.container.querySelector("[data-testid='post-onboarding-card']")).toBeNull();
  });
});
