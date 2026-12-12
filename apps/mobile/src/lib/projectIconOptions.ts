import { ProjectMonogramText, type ProjectIconColor } from "@t3tools/contracts";
import { countProjectMonogramGraphemes } from "@t3tools/shared/projectMonogram";
import { Segmenter } from "unicode-segmenter/intl-adapter";
import { msg, type Msg } from "gt-react-native";
import * as Schema from "effect/Schema";

const isProjectMonogramText = Schema.is(ProjectMonogramText);
const graphemeSegmenter = new Segmenter();

const POPULAR_PROJECT_ICONS = [
  "folder-code",
  "code-2",
  "terminal",
  "globe-2",
  "server",
  "database",
  "bot",
  // oxlint-disable-next-line t3code/no-sparkles-icon -- persisted popular list matches desktop
  "sparkles",
  "smartphone",
  "monitor",
  "cloud-cog",
  "package",
  "book-open",
  "flask-conical",
  "shield-check",
  "rocket",
  "gamepad-2",
  "music",
  "image",
  "shopping-bag",
  "git-branch",
  "workflow",
  "wrench",
  "layers-3",
] as const;

export const PROJECT_ICON_COLORS: ReadonlyArray<{
  readonly value: ProjectIconColor;
  readonly label: string | Msg;
  readonly swatchClassName: string;
}> = [
  {
    value: "gray",
    label: msg({ context: "colour name, project icon colour" })`Gray`,
    swatchClassName: "bg-gray-500",
  },
  {
    value: "red",
    label: msg({ context: "colour name, project icon colour" })`Red`,
    swatchClassName: "bg-red-500",
  },
  {
    value: "orange",
    label: msg({ context: "colour name, project icon colour" })`Orange`,
    swatchClassName: "bg-orange-500",
  },
  {
    value: "amber",
    label: msg({ context: "colour name, project icon colour" })`Amber`,
    swatchClassName: "bg-amber-500",
  },
  {
    value: "yellow",
    label: msg({ context: "colour name, project icon colour" })`Yellow`,
    swatchClassName: "bg-yellow-500",
  },
  {
    value: "lime",
    label: msg({ context: "colour name, project icon colour" })`Lime`,
    swatchClassName: "bg-lime-500",
  },
  {
    value: "green",
    label: msg({ context: "colour name, project icon colour" })`Green`,
    swatchClassName: "bg-green-500",
  },
  {
    value: "emerald",
    label: msg({ context: "colour name, project icon colour" })`Emerald`,
    swatchClassName: "bg-emerald-500",
  },
  {
    value: "teal",
    label: msg({ context: "colour name, project icon colour" })`Teal`,
    swatchClassName: "bg-teal-500",
  },
  {
    value: "cyan",
    label: msg({ context: "colour name, project icon colour" })`Cyan`,
    swatchClassName: "bg-cyan-500",
  },
  {
    value: "sky",
    label: msg({ context: "colour name, project icon colour" })`Sky`,
    swatchClassName: "bg-sky-500",
  },
  {
    value: "blue",
    label: msg({ context: "colour name, project icon colour" })`Blue`,
    swatchClassName: "bg-blue-500",
  },
  {
    value: "indigo",
    label: msg({ context: "colour name, project icon colour" })`Indigo`,
    swatchClassName: "bg-indigo-500",
  },
  {
    value: "violet",
    label: msg({ context: "colour name, project icon colour" })`Violet`,
    swatchClassName: "bg-violet-500",
  },
  {
    value: "purple",
    label: msg({ context: "colour name, project icon colour" })`Purple`,
    swatchClassName: "bg-purple-500",
  },
  {
    value: "fuchsia",
    label: msg({ context: "colour name, project icon colour" })`Fuchsia`,
    swatchClassName: "bg-fuchsia-500",
  },
  {
    value: "pink",
    label: msg({ context: "colour name, project icon colour" })`Pink`,
    swatchClassName: "bg-pink-500",
  },
  {
    value: "rose",
    label: msg({ context: "colour name, project icon colour" })`Rose`,
    swatchClassName: "bg-rose-500",
  },
];

export const PROJECT_EMOJIS: ReadonlyArray<{
  readonly emoji: string;
  readonly label: string | Msg;
}> = [
  { emoji: "💻", label: msg({ context: "emoji name, project icon" })`Computer` },
  { emoji: "🛠️", label: msg({ context: "emoji name, project icon" })`Tools` },
  { emoji: "🚀", label: msg({ context: "emoji name, project icon" })`Rocket` },
  { emoji: "🤖", label: msg({ context: "emoji name, project icon" })`Robot` },
  { emoji: "✨", label: msg({ context: "emoji name, project icon" })`Sparkles` },
  { emoji: "⚡", label: msg({ context: "emoji name, project icon" })`Lightning` },
  { emoji: "🌐", label: msg({ context: "emoji name, project icon" })`Web` },
  { emoji: "📱", label: msg({ context: "emoji name, project icon" })`Mobile` },
  { emoji: "🖥️", label: msg({ context: "emoji name, project icon" })`Desktop` },
  { emoji: "⌨️", label: msg({ context: "emoji name, project icon" })`Keyboard` },
  { emoji: "⚙️", label: msg({ context: "emoji name, project icon" })`Gear` },
  { emoji: "🗄️", label: msg({ context: "emoji name, project icon" })`Database` },
  { emoji: "☁️", label: msg({ context: "emoji name, project icon" })`Cloud` },
  { emoji: "📦", label: msg({ context: "emoji name, project icon" })`Package` },
  { emoji: "📚", label: msg({ context: "emoji name, project icon" })`Books` },
  { emoji: "🧪", label: msg({ context: "emoji name, project icon" })`Test tube` },
  { emoji: "🔒", label: msg({ context: "emoji name, project icon" })`Lock` },
  { emoji: "🎮", label: msg({ context: "emoji name, project icon" })`Game` },
  { emoji: "🎵", label: msg({ context: "emoji name, project icon" })`Music` },
  { emoji: "🎬", label: msg({ context: "emoji name, project icon" })`Movie` },
  { emoji: "🖼️", label: msg({ context: "emoji name, project icon" })`Picture` },
  { emoji: "🛍️", label: msg({ context: "emoji name, project icon" })`Shopping` },
  { emoji: "🔥", label: msg({ context: "emoji name, project icon" })`Fire` },
  { emoji: "💡", label: msg({ context: "emoji name, project icon" })`Idea` },
  { emoji: "🧩", label: msg({ context: "emoji name, project icon" })`Puzzle` },
  { emoji: "📊", label: msg({ context: "emoji name, project icon" })`Chart` },
  { emoji: "🧠", label: msg({ context: "emoji name, project icon" })`Brain` },
  { emoji: "🦄", label: msg({ context: "emoji name, project icon" })`Unicorn` },
  { emoji: "🐙", label: msg({ context: "emoji name, project icon" })`Octopus` },
  { emoji: "🌱", label: msg({ context: "emoji name, project icon" })`Seedling` },
];

export function filterProjectIconNames(
  query: string,
  names: ReadonlyArray<string>,
  selected = "folder-code",
): ReadonlyArray<string> {
  const normalized = query.trim().toLowerCase().replaceAll(/\s+/g, "-");
  if (!normalized)
    return POPULAR_PROJECT_ICONS.some((name) => name === selected)
      ? POPULAR_PROJECT_ICONS
      : [selected, ...POPULAR_PROJECT_ICONS];
  return names.filter((name) => name.includes(normalized)).slice(0, 60);
}

export function isValidProjectMonogram(text: string): boolean {
  return isProjectMonogramText(text) && countProjectMonogramGraphemes(text, graphemeSegmenter) <= 2;
}

export function singleEmoji(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 32) return null;
  const segment = graphemeSegmenter.segment(trimmed)[Symbol.iterator]().next().value?.segment;
  if (!segment || segment !== trimmed) return null;
  const isFlag = /^\p{Regional_Indicator}{2}$/u.test(segment);
  const isKeycap = /^[#*0-9]\uFE0F?\u20E3$/u.test(segment);
  return /\p{Extended_Pictographic}/u.test(segment) || isFlag || isKeycap ? segment : null;
}
