import { appBuild } from "../../mtalk/buildInfo";
import { useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { USE_PROJECT_README } from "./lib/legal-document-url";
import { useDeadlinePassed } from "../../lib/clock";
import {
  type AppUpdateCheckState,
  isAppUpdateCheckAvailable,
  registerHiddenUpdateTap,
  runAppUpdateCheck,
} from "../updates/app-updates";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAboutRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`About`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection title={gt({ context: "settings section about this mobile app" })`App`}>
          <VersionRow />
          <SettingsRow
            icon="internaldrive"
            label={gt`Client Storage`}
            target="SettingsClientStorage"
          />
          <SettingsRow icon="stethoscope" label={gt`Diagnostics`} target="SettingsDiagnostics" />
        </SettingsSection>
        <SettingsSection title={USE_PROJECT_README ? gt`Legal` : undefined}>
          {USE_PROJECT_README ? (
            <SettingsRow
              icon="doc.text"
              label={gt`View README`}
              value={gt`mTalk sends no telemetry. Read about privacy in the project README.`}
              valuePosition="below"
              fullScreenTarget="SettingsLegal"
            />
          ) : (
            <SettingsRow icon="doc.text" label={gt`Legal`} fullScreenTarget="SettingsLegal" />
          )}
          <SettingsRow
            icon="doc.on.doc"
            label={gt`Open source licenses`}
            target="SettingsOpenSourceLicenses"
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}

function VersionRow() {
  const gt = useGT();
  const [checkState, setCheckState] = useState<{
    readonly state: AppUpdateCheckState;
    // "Up to date" is a confirmation that fades back to idle.
    readonly settledUntil: number | null;
  }>({ state: "idle", settledUntil: null });
  const confirmationExpired = useDeadlinePassed(checkState.settledUntil);
  const updateState =
    checkState.state === "current" && confirmationExpired ? "idle" : checkState.state;
  const updateInFlight = useRef(false);
  const hiddenUpdateTapCount = useRef(0);

  const version = Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  // EAS assigns build numbers remotely; only the installed binary knows its own.
  const build = Application.nativeBuildVersion;
  const versionWithBuild = build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;
  const updateCheckAvailable = isAppUpdateCheckAvailable();
  const busy =
    updateState === "checking" || updateState === "downloading" || updateState === "restarting";

  async function checkForUpdate() {
    // disabled updates next render; the ref blocks same-frame double taps.
    if (updateInFlight.current) return;
    updateInFlight.current = true;
    // Failures arrive through onFailure; the settled result only matters for unlocking.
    await settlePromise(() =>
      runAppUpdateCheck({
        applyMode: "immediate",
        onFailure: (message) => Dialog.alert(gt`Update failed`, message),
        onStateChange: (state) =>
          setCheckState({
            state,
            settledUntil: state === "current" ? Date.now() + 3000 : null,
          }),
      }),
    );
    updateInFlight.current = false;
  }

  function handleVersionPress() {
    if (!updateCheckAvailable || updateInFlight.current) return;
    const tap = registerHiddenUpdateTap(hiddenUpdateTapCount.current);
    hiddenUpdateTapCount.current = tap.nextCount;
    if (tap.shouldCheck) {
      void checkForUpdate();
    }
  }

  const statusLabel =
    updateState === "checking"
      ? gt`Checking…`
      : updateState === "downloading"
        ? gt`Downloading…`
        : updateState === "ready"
          ? gt`Update ready`
          : updateState === "restarting"
            ? gt`Restarting…`
            : updateState === "current"
              ? gt`Up to date`
              : null;

  const versionRow = (
    <ListRowLayout
      icon="info.circle"
      label={gt`Version`}
      description={versionLabel}
      meta={
        <>
          <Text selectable textRole="footnote" className="text-foreground-muted">
            {appBuild.commit}
          </Text>
          {appBuild.builtAt ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {new Date(appBuild.builtAt).toLocaleString()}
            </Text>
          ) : null}
          {statusLabel ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {statusLabel}
            </Text>
          ) : null}
        </>
      }
    />
  );

  if (!updateCheckAvailable) return versionRow;
  return (
    <Pressable
      accessibilityLabel={gt`Version ${{ version: versionLabel }}`}
      accessibilityRole="text"
      disabled={busy}
      onPress={handleVersionPress}
    >
      {versionRow}
    </Pressable>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
