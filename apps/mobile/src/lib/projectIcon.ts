import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { ProjectIconColor, type ProjectIconOverride } from "@t3tools/contracts";
import { isProjectFaviconFallbackUrl } from "@t3tools/shared/projectFavicon";
import { projectMonogram } from "@t3tools/shared/projectMonogram";

export type ProjectIconGlyph = ProjectIconOverride;

/** Hermes lacks Intl.Segmenter; fold combining marks into base characters instead. */
export function countGlyphs(text: string): number {
  return Array.from(text.replace(/\p{M}/gu, "")).length;
}

function projectMonogramColor(projectName: string): ProjectIconColor {
  // Same mapping as en-US, but Hermes on Android routes the locale-aware call through Java (~5 ms each).
  const seed = projectName.normalize("NFKC").trim().toLowerCase() || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % ProjectIconColor.literals.length;
  }
  return ProjectIconColor.literals[index] ?? "blue";
}

export function projectAutoMonogram(projectTitle: string) {
  if (!projectTitle.trim()) return null;
  return {
    kind: "monogram" as const,
    text: projectMonogram(projectTitle),
    color: projectMonogramColor(projectTitle),
  };
}

const SCRATCH_ICON = { kind: "lucide", name: "message-square-dashed", color: "gray" } as const;

export function defaultProjectIcon(project: { readonly isScratch?: true }) {
  return project.isScratch ? SCRATCH_ICON : null;
}

export function isAutomaticProjectIcon(project: {
  readonly isScratch?: true;
  readonly faviconPath?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
}): boolean {
  if (project.faviconPath != null) return false;
  const icon = project.projectIcon;
  if (!project.isScratch) return icon == null;
  return (
    icon?.kind === "lucide" && icon.name === SCRATCH_ICON.name && icon.color === SCRATCH_ICON.color
  );
}

export function resolveProjectIconGlyph(
  icon: ProjectIconOverride | null | undefined,
  title: string,
  ios: boolean,
): ProjectIconGlyph | null {
  if (!ios && icon?.kind === "lucide") {
    return { kind: "monogram", text: projectMonogram(title), color: icon.color };
  }
  return icon ?? null;
}

export type ProjectChipIcon = { readonly kind: "favicon"; readonly uri: string } | ProjectIconGlyph;

export function resolveProjectChipIcon(
  project: {
    readonly title: string;
    readonly workspaceRoot: string;
    readonly isScratch?: true;
    readonly faviconPath?: string | null;
    readonly projectIcon?: ProjectIconOverride | null;
  } | null,
  scratchWorkspaceRoot: string | null | undefined,
  faviconUrl: () => string | null,
  ios = true,
): ProjectChipIcon | null {
  if (!project) return null;
  const scratch = isScratchProject(project, scratchWorkspaceRoot);
  if (scratch && (!ios || isAutomaticProjectIcon({ ...project, isScratch: true }))) return null;
  const glyph = resolveProjectIconGlyph(project.projectIcon, project.title, ios);
  if (glyph) return glyph;
  if (scratch && !project.faviconPath) return null;
  const url = faviconUrl();
  if (url && !isProjectFaviconFallbackUrl(url)) return { kind: "favicon", uri: url };
  return projectAutoMonogram(project.title);
}

const PROJECT_ICON_COLOR_CLASSES: Record<
  ProjectIconColor,
  {
    readonly text: string;
    readonly light: string;
    readonly dark: string;
    readonly tint: string;
    readonly background: string;
  }
> = {
  gray: {
    text: "text-gray-500",
    light: "text-gray-600",
    dark: "text-gray-400",
    tint: "accent-gray-500",
    background: "bg-gray-500/15",
  },
  red: {
    text: "text-red-500",
    light: "text-red-600",
    dark: "text-red-400",
    tint: "accent-red-500",
    background: "bg-red-500/15",
  },
  orange: {
    text: "text-orange-500",
    light: "text-orange-600",
    dark: "text-orange-400",
    tint: "accent-orange-500",
    background: "bg-orange-500/15",
  },
  amber: {
    text: "text-amber-500",
    light: "text-amber-600",
    dark: "text-amber-400",
    tint: "accent-amber-500",
    background: "bg-amber-500/15",
  },
  yellow: {
    text: "text-yellow-500",
    light: "text-yellow-600",
    dark: "text-yellow-400",
    tint: "accent-yellow-500",
    background: "bg-yellow-500/15",
  },
  lime: {
    text: "text-lime-500",
    light: "text-lime-600",
    dark: "text-lime-400",
    tint: "accent-lime-500",
    background: "bg-lime-500/15",
  },
  green: {
    text: "text-green-500",
    light: "text-green-600",
    dark: "text-green-400",
    tint: "accent-green-500",
    background: "bg-green-500/15",
  },
  emerald: {
    text: "text-emerald-500",
    light: "text-emerald-600",
    dark: "text-emerald-400",
    tint: "accent-emerald-500",
    background: "bg-emerald-500/15",
  },
  teal: {
    text: "text-teal-500",
    light: "text-teal-600",
    dark: "text-teal-400",
    tint: "accent-teal-500",
    background: "bg-teal-500/15",
  },
  cyan: {
    text: "text-cyan-500",
    light: "text-cyan-600",
    dark: "text-cyan-400",
    tint: "accent-cyan-500",
    background: "bg-cyan-500/15",
  },
  sky: {
    text: "text-sky-500",
    light: "text-sky-600",
    dark: "text-sky-400",
    tint: "accent-sky-500",
    background: "bg-sky-500/15",
  },
  blue: {
    text: "text-blue-500",
    light: "text-blue-600",
    dark: "text-blue-400",
    tint: "accent-blue-500",
    background: "bg-blue-500/15",
  },
  indigo: {
    text: "text-indigo-500",
    light: "text-indigo-600",
    dark: "text-indigo-400",
    tint: "accent-indigo-500",
    background: "bg-indigo-500/15",
  },
  violet: {
    text: "text-violet-500",
    light: "text-violet-600",
    dark: "text-violet-400",
    tint: "accent-violet-500",
    background: "bg-violet-500/15",
  },
  purple: {
    text: "text-purple-500",
    light: "text-purple-600",
    dark: "text-purple-400",
    tint: "accent-purple-500",
    background: "bg-purple-500/15",
  },
  fuchsia: {
    text: "text-fuchsia-500",
    light: "text-fuchsia-600",
    dark: "text-fuchsia-400",
    tint: "accent-fuchsia-500",
    background: "bg-fuchsia-500/15",
  },
  pink: {
    text: "text-pink-500",
    light: "text-pink-600",
    dark: "text-pink-400",
    tint: "accent-pink-500",
    background: "bg-pink-500/15",
  },
  rose: {
    text: "text-rose-500",
    light: "text-rose-600",
    dark: "text-rose-400",
    tint: "accent-rose-500",
    background: "bg-rose-500/15",
  },
};

export function projectIconColorClassNames(color: ProjectIconColor, appearance?: "light" | "dark") {
  const colors = PROJECT_ICON_COLOR_CLASSES[color];
  return appearance ? { ...colors, text: colors[appearance] } : colors;
}

export async function updateProjectIcons<Member extends { readonly isScratch?: true }>(
  members: readonly Member[],
  choice: ProjectIconOverride | null,
  writable: (member: Member) => boolean,
  write: (
    member: Member,
    input: { projectIcon: ProjectIconOverride | null; faviconPath: null },
  ) => Promise<string | null>,
) {
  const blocked = members.find((member) => !writable(member));
  if (blocked) return { member: blocked, completed: 0, error: null };
  for (const [completed, member] of members.entries()) {
    if (!writable(member)) return { member, completed, error: null };
    const error = await write(member, {
      projectIcon: choice ?? defaultProjectIcon(member),
      faviconPath: null,
    });
    if (error !== null) return { member, completed, error };
  }
  return null;
}
