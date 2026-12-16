import { describe, expect, it } from "vite-plus/test";

import { USE_PROJECT_README } from "./lib/legal-document-url";
import { filterSettingsSections } from "./settings-search";

const SECTIONS = [
  { rows: [{ id: "usage", label: "Usage" }] },
  {
    title: "Connections",
    rows: [
      { id: "account", label: "T3 Account" },
      { id: "SettingsEnvironments", label: "Environments" },
    ],
  },
  {
    title: "Interface",
    rows: [
      { id: "SettingsOrganization", label: "General" },
      { id: "SettingsPods", label: "Pods" },
      { id: "SettingsAppearance", label: "Appearance" },
      { id: "SettingsFollowUp", label: "Chat" },
      { id: "SettingsKeyboard", label: "Keyboard" },
      { id: "SettingsVoice", label: "Voice" },
    ],
  },
  { rows: [{ id: "SettingsAbout", label: "About" }] },
  { title: "Code", rows: [{ id: "SettingsProjectOverview", label: "Projects" }] },
  {
    title: "Server settings",
    rows: [
      { id: "SettingsProviderAccounts", label: "Provider accounts" },
      { id: "SettingsEnvironmentSourceControl", label: "Source control & issues" },
    ],
  },
];

function visible(query: string) {
  return filterSettingsSections(SECTIONS, query).map((section) => [
    section.title ?? null,
    section.rows.map((row) => row.label),
  ]);
}

describe("filterSettingsSections", () => {
  it.each([
    {
      query: "",
      expected: SECTIONS.map((section) => [
        section.title ?? null,
        section.rows.map((row) => row.label),
      ]),
    },
    { query: "pods", expected: [["Interface", ["Pods"]]] },
    { query: "fleet setup", expected: [["Connections", ["Environments"]]] },
    { query: "appear", expected: [["Interface", ["Appearance"]]] },
    { query: "dark mode", expected: [["Interface", ["Appearance"]]] },
    { query: "vibration", expected: [["Interface", ["Chat"]]] },
    { query: "haptics", expected: [["Interface", ["Chat"]]] },
    { query: "read aloud", expected: [["Interface", ["Voice"]]] },
    {
      query: "server settings",
      expected: [["Server settings", ["Provider accounts", "Source control & issues"]]],
    },
  ])("$query", ({ query, expected }) => {
    expect(visible(query)).toEqual(expected);
  });

  it("indexes the About link shown by this build", () => {
    expect(visible(USE_PROJECT_README ? "View README" : "terms")).toEqual([[null, ["About"]]]);
  });

  it("finds repeated actions by keyword and narrows them to the named machine", () => {
    const changes = (machine: string) => ({
      id: `SettingsMtalkAppChanges:${machine}`,
      searchId: "SettingsMtalkAppChanges",
      label: "Recent changes",
      value: machine,
    });
    const rows = [changes("Studio"), changes("Laptop")];
    expect(filterSettingsSections([{ rows }], "revert")).toEqual([{ rows }]);
    expect(filterSettingsSections([{ rows }], "laptop")).toEqual([{ rows: [rows[1]] }]);
    const { searchId: _, ...withoutSearchId } = changes("Studio");
    expect(filterSettingsSections([{ rows: [withoutSearchId] }], "revert")).toEqual([]);
  });

  it("drops sections that start empty", () => {
    expect(filterSettingsSections([{ rows: [] }, ...SECTIONS], "").length).toBe(SECTIONS.length);
  });
});
