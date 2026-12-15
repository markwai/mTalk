import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import { usageSourceDraft } from "@t3tools/client-runtime/mtalk/usage/sources";
import { sourceIdFromUrl } from "./AddUsageLimitSourceDialog.logic";

describe("adding usage limit sources", () => {
  it("keeps disabled entries and their key on rename, but requires an explicit new key source to move", () => {
    const address = "https://hub.test";
    const id = sourceIdFromUrl(address, {});
    const source = {
      kind: "cliproxy" as const,
      url: address,
      label: "Old",
      managementKey: "••••••",
      enabled: false,
    };
    const input = {
      id,
      kind: source.kind,
      label: "New",
      address,
      sources: { [id]: source },
      file: "",
      keep: true,
      managementKey: "",
    };
    expect(usageSourceDraft(input)?.usageLimitSources[id]).toEqual({ ...source, label: "New" });
    const duplicate = sourceIdFromUrl("https://other.test", {});
    const sources = { [id]: source, [duplicate]: source };
    expect(usageSourceDraft({ ...input, sources, id: duplicate })?.usageLimitSources).toEqual({
      [duplicate]: { ...source, label: "New" },
    });
    expect(usageSourceDraft({ ...input, sources, id: undefined })).toBeNull();
    const local = "http://office.test:8317";
    const legacy = { ...input, address: local, sources: { [id]: { ...source, url: local } } };
    expect(usageSourceDraft(legacy)?.usageLimitSources[id]?.label).toBe("New");
    expect(usageSourceDraft({ ...legacy, keep: false, managementKey: "new-key" })).toBeNull();
    expect(usageSourceDraft({ ...input, address: "https://new.test" })).toBeNull();
    expect(usageSourceDraft({ ...input, id: undefined })).toBeNull();
    for (const url of [
      "https://user:key@example.test",
      "https://example.test?key=sensitive",
      "http://remote.test",
    ])
      expect(usageSourceDraft({ ...input, keep: false, file: "/secret", address: url })).toBeNull();
    expect(
      usageSourceDraft({ ...input, keep: false, file: "/secret", address: "http://127.0.0.1:8318" })
        ?.usageLimitSources[id],
    ).toMatchObject({ managementKeyFile: "/secret", managementKey: "", enabled: false });
  });
  it.each([["http://proxy.test:8318/hub-a", "http://proxy.test:8318/hub-b"]])(
    "retains saved configurations for %s and %s",
    (firstUrl, secondUrl) => {
      let settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const sources = [
        [firstUrl, "First hub", "first-key"],
        [secondUrl, "Second hub", "second-key"],
        [`${secondUrl}/extra`, "Third hub", "third-key"],
      ] as const;
      for (const [url, label, managementKey] of sources) {
        const id = sourceIdFromUrl(url, settings.usageLimitSources);
        settings = applyServerSettingsPatch(settings, {
          usageLimitSources: {
            [id]: { kind: "cliproxy", url, label, managementKey, enabled: true },
          },
        });
      }
      expect(Object.values(settings.usageLimitSources)).toEqual(
        sources.map(([url, label, managementKey]) => ({
          kind: "cliproxy",
          url,
          label,
          managementKey,
          enabled: true,
        })),
      );
    },
  );
});
