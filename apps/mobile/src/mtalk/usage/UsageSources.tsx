import { AuthFilesystemReadScope } from "@t3tools/contracts";
import { useEnvironmentScope } from "../../state/session";
import { HubAccountsButton } from "./HubAccounts";
import { HubRoutingSettings } from "./HubRouting";

import {
  mergeUsageDetection,
  usageOwnershipNotices,
  usageDetectionView,
  usagePortFeedback,
  usageCommandError,
  readUsageDetection,
  supportsUsageDetection,
} from "@t3tools/client-runtime/mtalk/usage/detection";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, UsageHubDetection, UsageLimitSourceId } from "@t3tools/contracts";
import { usageSourceDraft } from "@t3tools/client-runtime/mtalk/usage/sources";
import { useState } from "react";
import { T, part, plural, useGT, useMessages } from "gt-react-native";
import { Pressable, Switch, TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usageSourceAtoms } from "./state";
import * as Dialog from "../../components/ui/Dialog";

export function UsageSources({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canManage = useAtomValue(usageSourceAtoms.addDetected.permissionAtom(environmentId));
  const detect = useAtomCommand(usageSourceAtoms.detect, { reportFailure: false });
  const addDetected = useAtomCommand(usageSourceAtoms.addDetected, { reportFailure: false });
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [found, setFound] = useState<UsageHubDetection | null>(null);
  const [port, setPort] = useState("");
  const [running, setRunning] = useState<readonly string[]>([]);
  const start = (action: string) => setRunning((previous) => [...previous, action]);
  const finish = (action: string) =>
    setRunning((previous) => previous.filter((entry) => entry !== action));
  const [scanning, setScanning] = useState(false);
  const [feedback, setFeedback] = useState<{
    text: string;
    sourceIds: string;
    error: boolean;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [addError, setAddError] = useState<{ port: number; message: string } | null>(null);
  const [manual, setManual] = useState<"cliproxy" | "http" | null>(null);
  const [fold, setFold] = useState<"initial" | "open" | "closed">("initial");
  const expanded = fold === "open";
  const [address, setAddress] = useState("");
  const [key, setKey] = useState("");
  const [editing, setEditing] = useState<UsageLimitSourceId | undefined>();
  const [keep, setKeep] = useState(false);
  const [fileMode, setFileMode] = useState(false);
  const [file, setFile] = useState("");
  const [label, setLabel] = useState("");
  const [tested, setTested] = useState<{ id: string; message: string } | null>(null);
  const test = useAtomCommand(usageSourceAtoms.testSource, { reportFailure: false });
  const canTest = useAtomValue(usageSourceAtoms.testSource.permissionAtom(environmentId));
  const advanced = config?.environment.capabilities.usageControls === true;
  const supported = supportsUsageDetection(config);

  const sourceIds = Object.keys(settings?.usageLimitSources ?? {})
    .sort()
    .join(",");
  const scan = async () => {
    setScanning(true);
    const result = await readUsageDetection(config, () => detect({ environmentId, input: {} }));
    setScanning(false);
    if (result?._tag === "Success") {
      setFound((previous) => mergeUsageDetection(previous, result.value));
      setScanError(null);
    } else if (result) setScanError(usageCommandError(result, m));
  };
  const looking = running.includes("look");
  const sources = settings?.usageLimitSources ?? {};
  if (!settings) return null;
  const sourceCount = Object.keys(sources).length;
  const sourceSummary =
    sourceCount === 0
      ? gt`No sources configured`
      : gt`${plural(
          { count: sourceCount },
          {
            one: part`${{ count: sourceCount }} source`,
            other: part`${{ count: sourceCount }} sources`,
          },
        )}`;
  const portMessage = feedback?.sourceIds === sourceIds ? feedback.text : null;
  const setPortMessage = (text: string | null, error = false) =>
    setFeedback(text === null ? null : { text, sourceIds, error });
  const view = usageDetectionView(found, sources);
  const ownershipNotices = usageOwnershipNotices(found, m);
  const parsedPort = Number(port);
  const validPort =
    /^\d+$/.test(port) && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536;
  const begin = (kind: "cliproxy" | "http" | null, id?: UsageLimitSourceId) => {
    const source = id ? sources[id] : undefined;
    setManual(kind);
    setEditing(id);
    setAddress(source?.url ?? "");
    setLabel(source?.label ?? "");
    setFileMode(false);
    setFile("");
    setKey("");
    setKeep(!!source?.managementKey || !!source?.managementKeyFile);
    setTested(null);
    setError(null);
  };
  const draft = manual
    ? usageSourceDraft({
        kind: manual,
        id: editing,
        sources,
        address,
        label,
        file: fileMode ? file : "",
        managementKey: key.trim(),
        keep,
      })
    : null;
  const canSave =
    !!draft && (!editing || !!sources[editing]) && (keep || !fileMode || !!file.trim());
  const fieldClass = "min-h-11 rounded-xl border border-border-subtle px-3 text-foreground";
  const write = async (patch: Parameters<typeof update>[0]["input"]["patch"], action: string) => {
    start(action);
    const result = await update({ environmentId, input: { patch } });
    finish(action);
    setError(usageCommandError(result, m));
    if (result._tag === "Success") {
      setPortMessage(null);
      setAddError(null);
    }
    return result._tag === "Success";
  };
  const remove = (id: UsageLimitSourceId) =>
    Dialog.alert(
      gt`Remove usage source?`,
      gt`The saved connection and its credentials are removed from this environment.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => {
            void write({ usageLimitSources: { [id]: null } }, `remove:${id}`);
          },
        },
      ],
    );
  return (
    <View className="border-t border-border-subtle p-4">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setFold(expanded ? "closed" : "open")}
        className="min-h-11 flex-row items-center justify-between gap-3"
        style={{ minHeight: 44 }}
      >
        <Text className="text-base font-t3-medium text-foreground">
          <T>Usage sources</T>
        </Text>
        <Text className="text-xs text-foreground-muted">{sourceSummary}</Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={16}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {fold !== "initial" ? (
        <View className="mt-4 gap-4" style={{ display: expanded ? "flex" : "none" }}>
          {!canManage ? (
            <View className="gap-2">
              <Text className="text-sm text-foreground">
                <T>Limited permissions</T>
              </Text>
              <Text className="text-xs text-foreground-muted">
                <T>
                  Changing usage sources requires permission to manage providers and write settings.
                </T>
              </Text>
              {Object.entries(sources).map(([id, source]) => (
                <View key={id} className="flex-row items-center justify-between gap-2">
                  <Text className="min-w-0 flex-1 text-sm text-foreground-muted">
                    {source.label ?? source.url}
                    {source.enabled ? null : <> · {gt`Off`}</>}
                  </Text>
                  {source.enabled && source.kind === "cliproxy" ? (
                    <HubAccountsButton
                      environmentId={environmentId}
                      sourceId={id as UsageLimitSourceId}
                    />
                  ) : null}
                </View>
              ))}
            </View>
          ) : (
            <>
              {scanning ? (
                <Text
                  accessibilityRole="text"
                  accessibilityLiveRegion="polite"
                  className="text-xs text-foreground-muted"
                >
                  <T>Looking for hubs…</T>
                </Text>
              ) : null}
              {scanError ? (
                <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                  {scanError}
                </Text>
              ) : null}
              {ownershipNotices.map((notice) => (
                <Text
                  key={notice.port}
                  accessibilityRole="alert"
                  className="text-xs text-danger-foreground"
                >
                  {notice.message}
                </Text>
              ))}
              {error ? (
                <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                  {error}
                </Text>
              ) : null}
              {supported ? (
                <>
                  <Text className="text-xs text-foreground-muted">
                    <T>Check ports 8318 and 8317 with standard owner-only key files on this Mac.</T>
                  </Text>
                  <Button
                    label={gt`Find hubs`}
                    disabled={looking || scanning}
                    loading={scanning}
                    onPress={() => void scan()}
                  />
                  {view.hubs.length ? (
                    <Text className="text-sm text-foreground-muted">
                      <T>Detected on this Mac</T>
                    </Text>
                  ) : null}
                  {view.empty ? (
                    <Text className="text-xs text-foreground-muted">
                      <T>No hubs found on this Mac</T>
                    </Text>
                  ) : null}
                  {view.hubs.map((hub) => {
                    return (
                      <View key={hub.port} className="flex-row items-center justify-between gap-3">
                        <View className="min-w-0 flex-1">
                          <Text className="text-sm text-foreground">{hub.label}</Text>
                          {addError?.port === hub.port ? (
                            <Text
                              accessibilityRole="alert"
                              className="text-xs text-danger-foreground"
                            >
                              {addError.message}
                            </Text>
                          ) : null}
                        </View>
                        <Button
                          label={gt`Add`}
                          disabled={running.includes(`add:${hub.port}`)}
                          loading={running.includes(`add:${hub.port}`)}
                          onPress={async () => {
                            start(`add:${hub.port}`);
                            const result = await addDetected({
                              environmentId,
                              input: { port: hub.port },
                            });
                            const message = usageCommandError(result, m);
                            setAddError(message ? { port: hub.port, message } : null);
                            if (result._tag === "Success") {
                              setScanError(null);
                              setPortMessage(null);
                              setFound((previous) =>
                                mergeUsageDetection(previous, result.value, hub.port),
                              );
                            }
                            finish(`add:${hub.port}`);
                          }}
                        />
                      </View>
                    );
                  })}
                  <Text className="text-sm text-foreground-muted">
                    <T>Look on another port</T>
                  </Text>
                  <View className="flex-row items-center gap-2">
                    <View className="min-w-0 flex-1">
                      <TextInput
                        className={fieldClass}
                        style={{ minHeight: 44 }}
                        accessibilityLabel={gt`Loopback port`}
                        placeholder={gt`Loopback port`}
                        value={port}
                        onChangeText={(value) => {
                          setPort(value);
                          setPortMessage(null);
                        }}
                        keyboardType="number-pad"
                      />
                    </View>
                    <Button
                      label={gt`Look`}
                      loading={looking || scanning}
                      disabled={looking || scanning || !validPort}
                      onPress={async () => {
                        start("look");
                        const result = await detect({ environmentId, input: { port: parsedPort } });
                        if (result._tag === "Success") {
                          setPortMessage(
                            result.value.ownershipUnverifiedPorts?.length
                              ? null
                              : usagePortFeedback(result.value, m),
                          );
                          setScanError(null);
                          setAddError(null);
                          setFound((previous) =>
                            mergeUsageDetection(previous, result.value, parsedPort),
                          );
                        } else setPortMessage(usageCommandError(result, m), true);
                        finish("look");
                      }}
                    />
                  </View>
                  {portMessage ? (
                    <Text
                      accessibilityRole={feedback?.error ? "alert" : undefined}
                      accessibilityLiveRegion="polite"
                      className={
                        feedback?.error
                          ? "text-xs text-danger-foreground"
                          : "text-xs text-foreground-muted"
                      }
                    >
                      {portMessage}
                    </Text>
                  ) : null}
                  <View className="flex-row items-center justify-between gap-3">
                    <Text className="shrink text-sm text-foreground">
                      <T>Use this Mac's own agy sign-in</T>
                    </Text>
                    <Switch
                      accessibilityLabel={gt`Use this Mac's own agy sign-in`}
                      value={settings.mtalkUsageOwnAgySignIn}
                      disabled={running.includes("agy")}
                      onValueChange={(value) => {
                        void write({ mtalkUsageOwnAgySignIn: value }, "agy");
                      }}
                    />
                  </View>
                  {found?.ownAgyAvailable === false ? (
                    <Text className="text-xs text-foreground-muted">
                      <T>agy is not installed on this Mac.</T>
                    </Text>
                  ) : null}
                </>
              ) : null}
              {Object.entries(sources).map(([id, source]) => (
                <View key={id} className="gap-1">
                  <View className="min-w-0 flex-1">
                    <Text className="text-sm text-foreground">
                      {source.label ?? source.url}
                      {source.enabled ? null : <> · {gt`Off`}</>}
                    </Text>
                    {source.label ? (
                      <Text className="text-xs text-foreground-muted">{source.url}</Text>
                    ) : null}
                  </View>
                  {source.enabled && source.kind === "cliproxy" ? (
                    <HubAccountsButton
                      environmentId={environmentId}
                      sourceId={id as UsageLimitSourceId}
                    />
                  ) : null}
                  {tested?.id === id ? (
                    <Text
                      accessibilityLiveRegion="polite"
                      className="text-sm text-foreground-muted"
                    >
                      {tested.message}
                    </Text>
                  ) : null}
                  <View className="flex-row flex-wrap gap-2">
                    <Button
                      tone="text"
                      label={gt`Edit`}
                      disabled={!!source.managementKeyFile && !canRead}
                      onPress={() => begin(source.kind, id as UsageLimitSourceId)}
                    />
                    <Button
                      tone="text"
                      label={source.enabled ? gt`Disable` : gt`Enable`}
                      disabled={running.length > 0 || (!!source.managementKeyFile && !canRead)}
                      onPress={() => {
                        setTested(null);
                        void write(
                          { usageLimitSources: { [id]: { ...source, enabled: !source.enabled } } },
                          "toggle",
                        );
                      }}
                    />
                    {advanced && canTest ? (
                      <Button
                        tone="text"
                        label={gt`Test`}
                        disabled={running.length > 0}
                        loading={running.includes("test:" + id)}
                        onPress={async () => {
                          start("test:" + id);
                          const result = await test({
                            environmentId,
                            input: { sourceId: id as UsageLimitSourceId },
                          });
                          finish("test:" + id);
                          setTested({
                            id,
                            message:
                              result._tag === "Success"
                                ? result.value.accounts
                                  ? gt`Connected`
                                  : gt`Connected, no readings yet.`
                                : (usageCommandError(result, m) ?? gt`Test failed`),
                          });
                        }}
                      />
                    ) : null}
                    <Button
                      label={gt`Remove`}
                      tone="text"
                      disabled={running.includes(`remove:${id}`)}
                      loading={running.includes(`remove:${id}`)}
                      onPress={() => remove(id as UsageLimitSourceId)}
                    />
                  </View>
                </View>
              ))}
              <View>
                <ListActionRow icon="plus" label={gt`Add hub`} onPress={() => begin("cliproxy")} />
                <ListActionRow
                  icon="plus"
                  label={gt`Add HTTP source`}
                  onPress={() => begin("http")}
                />
              </View>
              {manual ? (
                <View className="gap-3">
                  <TextInput
                    className={fieldClass}
                    accessibilityLabel={gt`Address`}
                    placeholder={gt`Address`}
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={address}
                    onChangeText={setAddress}
                    keyboardType="url"
                  />
                  <TextInput
                    className={fieldClass}
                    accessibilityLabel={gt`Label (optional)`}
                    placeholder={gt`Label (optional)`}
                    value={label}
                    onChangeText={setLabel}
                  />
                  {editing &&
                  (sources[editing]?.managementKey || sources[editing]?.managementKeyFile) ? (
                    <View className="flex-row items-center justify-between">
                      <Text className="text-sm text-foreground">
                        <T>Keep saved key</T>
                      </Text>
                      <Switch
                        accessibilityLabel={gt`Keep saved key`}
                        value={keep}
                        onValueChange={setKeep}
                      />
                    </View>
                  ) : null}
                  {keep && editing && sources[editing]?.managementKeyFile ? (
                    <Text className="text-xs text-foreground-muted">
                      {sources[editing]?.managementKeyFile}
                    </Text>
                  ) : null}
                  {!keep && advanced && canRead ? (
                    <View className="flex-row items-center justify-between">
                      <Text className="text-sm text-foreground">
                        <T>Read from file on this Mac</T>
                      </Text>
                      <Switch
                        accessibilityLabel={gt`Read from file on this Mac`}
                        value={fileMode}
                        onValueChange={setFileMode}
                      />
                    </View>
                  ) : null}
                  {!keep && fileMode ? (
                    <TextInput
                      className={fieldClass}
                      accessibilityLabel={gt`Absolute path to owner-only file (0600)`}
                      placeholder={gt`Absolute path to owner-only file (0600)`}
                      autoCapitalize="none"
                      autoCorrect={false}
                      value={file}
                      onChangeText={setFile}
                    />
                  ) : null}
                  {!keep && !fileMode ? (
                    <TextInput
                      className={fieldClass}
                      accessibilityLabel={gt`Management key or token`}
                      placeholder={gt`Management key or token`}
                      autoCapitalize="none"
                      autoCorrect={false}
                      secureTextEntry
                      value={key}
                      onChangeText={setKey}
                    />
                  ) : null}
                  {address.trim() && !draft ? (
                    <Text className="text-xs text-foreground-muted">
                      <T>
                        Use a unique URL without credentials or query parameters. Keys require HTTPS
                        or loopback. Replace the key when changing the URL.
                      </T>
                    </Text>
                  ) : null}
                  <View className="flex-row gap-2">
                    <Button
                      label={gt`Save`}
                      disabled={!canSave || running.includes("save")}
                      loading={running.includes("save")}
                      onPress={async () => {
                        if (draft && (await write(draft, "save"))) begin(null);
                      }}
                    />
                    <Button
                      label={gt`Cancel`}
                      onPress={() => {
                        begin(null);
                      }}
                    />
                  </View>
                </View>
              ) : null}
            </>
          )}
          {Object.values(sources).some((source) => source.kind === "cliproxy") ||
          settings.mtalkHubRoutingLocalPolicy ? (
            <HubRoutingSettings environmentId={environmentId} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
