import type { ProjectIconColor, ProjectIconOverride } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { Suspense, use, useState, type ReactNode } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { loadLucideIcons } from "../../components/LucideProjectIcon";
import { ProjectIconGlyphView } from "../../components/ProjectFavicon";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { PaneSheet } from "../../components/ui/PaneSheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import {
  filterProjectIconNames,
  singleEmoji,
  isValidProjectMonogram,
  PROJECT_EMOJIS,
  PROJECT_ICON_COLORS,
} from "../../lib/projectIconOptions";
import { projectAutoMonogram } from "../../lib/projectIcon";

export function ProjectIconPickerSheet(props: {
  readonly projectTitle: string;
  readonly current: ProjectIconOverride | null | undefined;
  readonly blocked: string | null;
  readonly saving: boolean;
  readonly onDismiss: () => void;
  readonly onSave: (icon: ProjectIconOverride) => Promise<boolean>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(true);
  const automatic = projectAutoMonogram(props.projectTitle);
  const [mode, setMode] = useState<ProjectIconOverride["kind"]>(props.current?.kind ?? "lucide");
  const [iconName, setIconName] = useState(
    props.current?.kind === "lucide" ? props.current.name : "folder-code",
  );
  const [color, setColor] = useState<ProjectIconColor>(
    props.current && props.current.kind !== "emoji"
      ? props.current.color
      : (automatic?.color ?? "blue"),
  );
  const [letters, setLetters] = useState(
    props.current?.kind === "monogram" ? props.current.text : (automatic?.text ?? "PR"),
  );
  const [emoji, setEmoji] = useState(props.current?.kind === "emoji" ? props.current.emoji : "💻");
  const [query, setQuery] = useState("");
  const text = letters.normalize("NFKC").trim().toUpperCase();
  const validEmoji = singleEmoji(emoji);
  const draft: ProjectIconOverride | null =
    mode === "lucide"
      ? { kind: "lucide", name: iconName, color }
      : mode === "emoji"
        ? validEmoji
          ? { kind: "emoji", emoji: validEmoji }
          : null
        : isValidProjectMonogram(text)
          ? { kind: "monogram", text, color }
          : null;

  const save = async () => {
    if (!draft || props.blocked || props.saving) return;
    Keyboard.dismiss();
    if (await props.onSave(draft)) setOpen(false);
  };
  return (
    <PaneSheet
      isOpen={open}
      detents={[1]}
      prefersHorizontalBars
      preventNativeDismiss={props.saving}
      onDismiss={props.onDismiss}
      onNativeDismiss={props.onDismiss}
    >
      <SheetHeader
        presentation="inline"
        title={gt`Choose project icon`}
        subtitle={props.projectTitle}
        onCancel={() => setOpen(false)}
        dismissDisabled={props.saving}
        confirm={{
          label: gt`Save icon`,
          onPress: () => void save(),
          disabled: !draft || props.blocked !== null || !open,
          loading: props.saving,
        }}
      />
      <SheetScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerClassName="gap-4 px-4"
        pointerEvents={props.saving ? "none" : "auto"}
      >
        <SegmentedControl
          size="large"
          role="tab"
          selected={mode}
          onSelect={(value) => {
            Keyboard.dismiss();
            setMode(value);
          }}
          options={[
            { value: "lucide", label: gt`Icons` },
            { value: "emoji", label: gt`Emoji` },
            { value: "monogram", label: gt`Monogram` },
          ]}
        />
        {props.blocked ? (
          <AppText className="text-sm text-foreground-muted">{props.blocked}</AppText>
        ) : null}
        <View className="flex-row items-center gap-4">
          <View className="size-[52px] items-center justify-center">
            {draft ? <ProjectIconGlyphView glyph={draft} size={44} /> : null}
          </View>
          <AppTextInput
            key={mode}
            className="min-h-[48px] min-w-0 flex-1"
            autoCorrect={false}
            autoCapitalize={mode === "monogram" ? "characters" : "none"}
            clearButtonMode="while-editing"
            selectTextOnFocus={mode !== "lucide"}
            returnKeyType={mode === "lucide" ? "search" : "done"}
            accessibilityLabel={
              mode === "lucide"
                ? gt`Search Lucide icons`
                : mode === "emoji"
                  ? gt`Custom emoji`
                  : gt`Letters`
            }
            placeholder={
              mode === "lucide"
                ? gt`Search all Lucide icons`
                : mode === "emoji"
                  ? gt`Paste an emoji`
                  : gt`Letters`
            }
            value={mode === "lucide" ? query : mode === "emoji" ? emoji : letters}
            onChangeText={mode === "lucide" ? setQuery : mode === "emoji" ? setEmoji : setLetters}
          />
        </View>
        {mode === "monogram" || (mode === "emoji" && !draft) ? (
          <AppText
            className={draft ? "text-sm text-foreground-muted" : "text-sm text-danger-foreground"}
          >
            {mode === "monogram" ? gt`One or two letters or numbers.` : gt`Enter one emoji.`}
          </AppText>
        ) : null}
        {mode === "emoji" ? (
          <View className="w-full max-w-[420px] flex-row flex-wrap justify-center self-center">
            {PROJECT_EMOJIS.map((option) => (
              <Choice
                key={option.emoji}
                label={messages(option.label)}
                selected={validEmoji === option.emoji}
                onPress={() => setEmoji(option.emoji)}
              >
                <AppText allowFontScaling={false} className="text-2xl">
                  {option.emoji}
                </AppText>
              </Choice>
            ))}
          </View>
        ) : (
          <View>
            <AppText className="px-1 text-sm font-t3-medium text-foreground-muted">{gt`Color`}</AppText>
            <View className="w-full max-w-[420px] flex-row flex-wrap justify-center self-center">
              {PROJECT_ICON_COLORS.map((option) => (
                <Pressable
                  key={option.value}
                  accessibilityRole="button"
                  accessibilityLabel={messages(option.label)}
                  accessibilityState={{ selected: color === option.value }}
                  onPress={() => {
                    Keyboard.dismiss();
                    setColor(option.value);
                  }}
                  className="h-[46px] w-[16.5%] min-w-[46px] items-center justify-center"
                >
                  <View
                    className={
                      color === option.value ? "rounded-full border-2 border-foreground p-0.5" : ""
                    }
                  >
                    <View className={`size-6 rounded-full ${option.swatchClassName}`} />
                  </View>
                </Pressable>
              ))}
            </View>
          </View>
        )}
        {mode === "lucide" ? (
          <Suspense fallback={null}>
            <IconGrid query={query} name={iconName} color={color} onSelect={setIconName} />
          </Suspense>
        ) : null}
      </SheetScrollView>
    </PaneSheet>
  );
}

function IconGrid(props: {
  readonly query: string;
  readonly name: string;
  readonly color: ProjectIconColor;
  readonly onSelect: (name: string) => void;
}) {
  const gt = useGT();
  const { lucideIconNames } = use(loadLucideIcons());
  const names = filterProjectIconNames(props.query, lucideIconNames, props.name);
  return (
    <View className="w-full max-w-[420px] flex-row flex-wrap justify-center self-center">
      {names.length === 0 ? (
        <AppText className="py-6 text-foreground-muted">{gt`No icons found.`}</AppText>
      ) : null}
      {names.map((name) => (
        <Choice
          key={name}
          label={name.replaceAll("-", " ")}
          selected={props.name === name}
          onPress={() => props.onSelect(name)}
        >
          <ProjectIconGlyphView glyph={{ kind: "lucide", name, color: props.color }} size={24} />
        </Choice>
      ))}
    </View>
  );
}

function Choice(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected }}
      onPress={() => {
        Keyboard.dismiss();
        props.onPress();
      }}
      className={`h-[48px] w-[16.5%] min-w-[46px] items-center justify-center rounded-xl border active:opacity-60 ${props.selected ? "border-foreground bg-subtle-strong" : "border-transparent"}`}
    >
      {props.children}
    </Pressable>
  );
}
