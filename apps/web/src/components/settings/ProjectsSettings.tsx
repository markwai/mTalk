import { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { LayersIcon } from "lucide-react";

import { Button } from "../ui/button";
import { ProjectActionsSettings } from "./ProjectActionsSettings";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageContainer, SettingsRow } from "./settingsLayout";
import { ALL_ENVIRONMENTS_VALUE, selectEnvironmentAxis } from "./settingsScopeAxis";

export function ProjectsSettings() {
  const gt = useGT();
  const { search: value, scope, selectScope, environment } = useSettingsScope();
  const importProjects = environment ? (
    <SettingsGroup>
      <SettingsRow
        title={gt`Import projects and their threads`}
        description={environment.label}
        control={
          <Button
            size="sm"
            variant="outline"
            render={<Link to="/welcome" hash={`projects:${environment.environmentId}`} />}
          >
            <T context="verb, opens a page">Open</T>
          </Button>
        }
      />
    </SettingsGroup>
  ) : null;
  const unavailable =
    scope.kind === "unavailable" ? (
      <SettingsPageContainer>
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{scope.message}</p>
          {value.machine || value.checkout ? (
            <Button
              variant="outline"
              size="xs"
              onClick={() => selectScope(selectEnvironmentAxis(value, ALL_ENVIRONMENTS_VALUE))}
            >
              <LayersIcon />
              <T>Show all environments</T>
            </Button>
          ) : null}
        </div>
        {importProjects}
      </SettingsPageContainer>
    ) : null;
  // Keep the panel mounted so it can follow members when regrouping changes the project key.
  const projectScope =
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    (scope.kind === "unavailable" &&
      (scope.reason === "project-missing" || scope.reason === "checkout-missing"));
  if (value.project && projectScope) {
    return (
      <ProjectSettingsPanel
        projectKey={value.project}
        environmentId={value.machine ? EnvironmentId.make(value.machine) : null}
        checkoutKey={value.checkout ?? null}
        unavailable={unavailable}
        importProjects={importProjects}
      />
    );
  }
  return (
    unavailable ?? (
      <SettingsPageContainer>
        <SettingsScopeNotice inline target="project" projectParity>
          {gt`Choose a project to manage its name, icon, checkouts and actions.`}
        </SettingsScopeNotice>
        {importProjects}
        <ProjectActionsSettings />
      </SettingsPageContainer>
    )
  );
}
