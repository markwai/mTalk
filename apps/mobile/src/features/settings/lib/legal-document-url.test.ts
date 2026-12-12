import { afterEach, describe, expect, it, vi } from "vite-plus/test";

describe("isLegalDocumentUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("allows only the mTalk project page for the default README", async () => {
    vi.stubEnv("EXPO_PUBLIC_MARKETING_SITE_URL", undefined);
    const { LEGAL_URL, isLegalDocumentUrl } = await import("./legal-document-url");
    expect(LEGAL_URL).toBe("https://github.com/markwai/mTalk#user-content-goals");
    expect(isLegalDocumentUrl(LEGAL_URL)).toBe(true);
    expect(isLegalDocumentUrl("https://github.com/markwai/mTalk/issues")).toBe(false);
    expect(isLegalDocumentUrl("https://example.com/legal")).toBe(false);
  });

  it("keeps a configured site's document paths scoped to that site", async () => {
    vi.stubEnv("EXPO_PUBLIC_MARKETING_SITE_URL", "https://example.com/mobile/?source=test");
    const { LEGAL_URL, isLegalDocumentUrl } = await import("./legal-document-url");
    expect(LEGAL_URL).toBe("https://example.com/mobile/legal");
    expect(isLegalDocumentUrl("https://example.com/mobile/privacy-policy/")).toBe(true);
    expect(isLegalDocumentUrl("https://example.com/legal")).toBe(false);
    expect(isLegalDocumentUrl("https://github.com/markwai/mTalk")).toBe(false);
  });
});
