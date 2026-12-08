import "~/index.css";
import { useState } from "react";
import { it, expect } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SidebarContent } from "../../components/ui/sidebar";
function HiddenThreads() {
  const [hidden, setHidden] = useState(false);
  return (
    <div style={{ display: "flex", flexDirection: "column", height: 300, width: 400 }}>
      <button onClick={() => setHidden((h) => !h)}>Switch view</button>
      <SidebarContent hidden={hidden} fixedHeader={<div>Threads header</div>}>
        {Array.from({ length: 80 }, (_, i) => (
          <div key={i} style={{ height: 32, flexShrink: 0 }}>
            {i}
          </div>
        ))}
      </SidebarContent>
    </div>
  );
}
it("keeps the Threads scroll position when its content is hidden and restored", async () => {
  await using screen = await render(<HiddenThreads />);
  const viewport = screen.container.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  )!;
  viewport.scrollTop = 600;
  expect(viewport.scrollTop).toBe(600);
  await page.getByRole("button", { name: "Switch view" }).click();
  await page.getByRole("button", { name: "Switch view" }).click();
  expect(viewport.scrollTop).toBe(600);
});
