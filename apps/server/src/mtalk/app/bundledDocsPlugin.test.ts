import { expect, it } from "vite-plus/test";
import { bundledDocsPlugin } from "./bundledDocsPlugin.ts";

it("bundles current user and fork guides from the checkout", () => {
  const plugin = bundledDocsPlugin();
  const result = plugin.load(new URL("./bundledDocs.json", import.meta.url).pathname);
  expect(result?.moduleType).toBe("json");
  const docs = JSON.parse(result!.code) as Record<string, string>;
  expect(docs["user-workstreams.md"]).toContain("Orchestrator");
  expect(docs["fork.md"]).toContain("mTalk");
  expect(docs["user-keybindings.md"]).toContain("keybindings");
  expect(plugin.load("/other/data.json")).toBeUndefined();
});
