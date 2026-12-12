// Import lazily: this evaluates every Lucide icon's path data, which startup should not pay for.
import { icons } from "lucide";
import type { IconNode } from "lucide";

export const LUCIDE_SHAPE_TAGS = [
  "circle",
  "ellipse",
  "line",
  "path",
  "polygon",
  "polyline",
  "rect",
] as const;

// Keyed by Lucide export name, including the deprecated aliases older overrides saved.
const iconNodes: Record<string, IconNode> = icons;

const toKebabName = (name: string) =>
  (name.match(/[A-Z][a-z]*|[0-9]+[a-z]*/g) ?? []).join("-").toLowerCase();

const iconsByName = new Map(Object.entries(icons).map(([name, node]) => [toKebabName(name), node]));

function toPascalName(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function findLucideIcon(name: string): IconNode | undefined {
  const pascalName = toPascalName(name);
  if (Object.hasOwn(iconNodes, pascalName)) return iconNodes[pascalName]!;
  // Desktop also accepts lucide-react's LucideCamera and CameraIcon exports.
  const alias = pascalName.startsWith("Lucide")
    ? pascalName.slice(6)
    : pascalName.replace(/Icon$/, "");
  return Object.hasOwn(iconNodes, alias) ? iconNodes[alias] : undefined;
}

export function lucideIconByName(name: string): IconNode {
  return findLucideIcon(name) ?? icons.FolderCode;
}

export function isSameLucideIcon(selected: string, name: string): boolean {
  if (selected === name) return true;
  const node = findLucideIcon(selected);
  return node !== undefined && node === findLucideIcon(name);
}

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

export function filterProjectIconNames(query: string, selected = "folder-code"): readonly string[] {
  const normalized = query.trim().toLowerCase().replaceAll(/\s+/g, "-");
  if (!normalized) {
    if (POPULAR_PROJECT_ICONS.some((name) => name === selected)) return POPULAR_PROJECT_ICONS;
    const current = findLucideIcon(selected);
    if (!current) return POPULAR_PROJECT_ICONS;
    return [
      selected,
      ...POPULAR_PROJECT_ICONS.filter((name) => lucideIconByName(name) !== current),
    ];
  }

  // Lucide aliases share the same path data. An exact match must survive the 60-result limit.
  const matches = new Map<IconNode, string>();
  const exact = iconsByName.get(normalized);
  if (exact) matches.set(exact, normalized);
  for (const [name, node] of iconsByName) {
    if (name.includes(normalized) && !matches.has(node)) matches.set(node, name);
    if (matches.size === 60) break;
  }
  return [...matches.values()];
}
