import type { EnvironmentIdentificationMode } from "@t3tools/contracts";
import { useId } from "react";

import { useTheme } from "../hooks/useTheme";

export type SidebarStageBackdropVariant = "nightly" | "daylight";

const STAGE_BACKDROP_VIEW_BOX = "0 0 8192 96";

export function isSidebarArtworkEnabled(mode: EnvironmentIdentificationMode): boolean {
  return mode !== "none" && mode !== "pill";
}

function resolveSidebarStageBackdropVariant(
  mode: EnvironmentIdentificationMode,
  resolvedTheme: "light" | "dark",
): SidebarStageBackdropVariant | null {
  if (!isSidebarArtworkEnabled(mode)) return null;
  return resolvedTheme === "dark" ? "nightly" : "daylight";
}

export function useSidebarStageBackdropVariant(
  mode: EnvironmentIdentificationMode,
): SidebarStageBackdropVariant | null {
  const { resolvedTheme } = useTheme();
  return resolveSidebarStageBackdropVariant(mode, resolvedTheme);
}

export function SidebarStageBackdrop({ variant }: { variant: SidebarStageBackdropVariant }) {
  return (
    <div
      aria-hidden
      className="sidebar-stage-backdrop pointer-events-none absolute inset-x-0 top-0 z-0 h-20 select-none overflow-hidden"
    >
      <StageBackdropArt variant={variant} />
    </div>
  );
}

function StageBackdropArt({ variant }: { variant: SidebarStageBackdropVariant }) {
  return variant === "nightly" ? <NightlySkyArt /> : <DaylightSkyArt />;
}

export function StageBackdropButtonArt({ variant }: { variant: SidebarStageBackdropVariant }) {
  return variant === "nightly" ? <NightlySkyArt compact /> : <DaylightSkyArt compact />;
}

const NIGHTLY_STARS: ReadonlyArray<{
  cx: number;
  cy: number;
  r: number;
  opacity: number;
}> = [
  { cx: 14, cy: 10, r: 0.6, opacity: 0.85 },
  { cx: 38, cy: 22, r: 0.4, opacity: 0.55 },
  { cx: 58, cy: 8, r: 0.5, opacity: 0.7 },
  { cx: 84, cy: 16, r: 0.4, opacity: 0.5 },
  { cx: 104, cy: 7, r: 0.6, opacity: 0.8 },
  { cx: 126, cy: 20, r: 0.4, opacity: 0.55 },
  { cx: 148, cy: 11, r: 0.5, opacity: 0.7 },
  { cx: 170, cy: 24, r: 0.4, opacity: 0.5 },
  { cx: 192, cy: 9, r: 0.6, opacity: 0.8 },
  { cx: 214, cy: 18, r: 0.4, opacity: 0.55 },
  { cx: 236, cy: 8, r: 0.5, opacity: 0.7 },
  { cx: 258, cy: 20, r: 0.45, opacity: 0.6 },
  { cx: 278, cy: 11, r: 0.55, opacity: 0.75 },
  { cx: 26, cy: 34, r: 0.4, opacity: 0.45 },
  { cx: 118, cy: 34, r: 0.4, opacity: 0.45 },
  { cx: 202, cy: 32, r: 0.4, opacity: 0.5 },
  { cx: 268, cy: 34, r: 0.4, opacity: 0.45 },
];

const NIGHTLY_SPARKLES: ReadonlyArray<{ x: number; y: number }> = [
  { x: 70, y: 28 },
  { x: 160, y: 36 },
  { x: 246, y: 26 },
];

function NightlySkyArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const skyId = `${idPrefix}-stage-night-sky`;
  const glowId = `${idPrefix}-stage-night-glow`;
  const cloudId = `${idPrefix}-stage-night-cloud`;
  const softId = `${idPrefix}-stage-night-soft`;
  const starsId = `${idPrefix}-stage-night-stars`;
  const glowsId = `${idPrefix}-stage-night-glows`;

  return (
    <svg
      data-stage-art="nightly"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "96 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={skyId}
          x1="24"
          y1="0"
          x2="264"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop style={{ stopColor: "var(--stage-night-bottom)" }} />
          <stop offset="0.5" style={{ stopColor: "var(--stage-night-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-night-top)" }} />
        </linearGradient>
        <radialGradient
          id={glowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(216 18) rotate(137) scale(120 84)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-night-glow-highlight)" }} stopOpacity="0.4" />
          <stop
            offset="0.5"
            style={{ stopColor: "var(--stage-night-glow-secondary)" }}
            stopOpacity="0.16"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-night-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={cloudId} x1="0" y1="60" x2="288" y2="96" gradientUnits="userSpaceOnUse">
          <stop style={{ stopColor: "var(--stage-night-highlight)" }} stopOpacity="0.5" />
          <stop
            offset="0.52"
            style={{ stopColor: "var(--stage-night-secondary)" }}
            stopOpacity="0.62"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-night-tertiary)" }} stopOpacity="0.5" />
        </linearGradient>
        <filter id={softId} x="-24" y="-24" width="336" height="144" filterUnits="userSpaceOnUse">
          <feGaussianBlur stdDeviation="4" />
        </filter>
        <pattern id={starsId} width="288" height="96" patternUnits="userSpaceOnUse">
          <g style={{ fill: "var(--stage-night-line)" }}>
            {NIGHTLY_STARS.map((star) => (
              <circle
                key={`${star.cx}-${star.cy}`}
                cx={star.cx}
                cy={star.cy}
                r={star.r}
                fillOpacity={star.opacity}
              />
            ))}
          </g>
          <g
            style={{ stroke: "var(--stage-night-sparkle)" }}
            strokeLinecap="round"
            strokeOpacity="0.7"
            strokeWidth="0.6"
          >
            {NIGHTLY_SPARKLES.map((sparkle) => (
              <g key={`${sparkle.x}-${sparkle.y}`}>
                <path d={`M${sparkle.x - 1.5} ${sparkle.y}H${sparkle.x + 1.5}`} />
                <path d={`M${sparkle.x} ${sparkle.y - 1.5}V${sparkle.y + 1.5}`} />
              </g>
            ))}
          </g>
        </pattern>
        <pattern id={glowsId} width="640" height="96" patternUnits="userSpaceOnUse">
          <rect width="640" height="96" fill={`url(#${glowId})`} />
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${skyId})`} />
      <rect width="100%" height="96" fill={`url(#${glowsId})`} />
      <rect width="100%" height="96" fill={`url(#${starsId})`} />

      <g filter={`url(#${softId})`}>
        <path
          d="M-12 88C-12 74 0 63 14 63C18 50 30 41 44 41C58 41 70 49 74 62C79 57 86 54 94 54C110 54 123 66 124 82C132 83 138 88 141 96H-12V88Z"
          fill={`url(#${cloudId})`}
        />
      </g>
      <g filter={`url(#${softId})`}>
        <path
          d="M150 96C151 84 161 75 173 75C176 64 186 57 198 57C210 57 220 64 223 75C231 75 238 80 241 87C250 87 257 91 260 96H150Z"
          fill={`url(#${cloudId})`}
          fillOpacity="0.8"
        />
      </g>
    </svg>
  );
}

const DAYLIGHT_DOTS: ReadonlyArray<{
  cx: number;
  cy: number;
  r: number;
  opacity: number;
  warm?: boolean;
}> = [
  { cx: 22, cy: 14, r: 1.7, opacity: 0.94 },
  { cx: 56, cy: 32, r: 1.15, opacity: 0.78, warm: true },
  { cx: 88, cy: 11, r: 1.35, opacity: 0.86 },
  { cx: 118, cy: 26, r: 1.9, opacity: 0.95, warm: true },
  { cx: 148, cy: 12, r: 1.15, opacity: 0.8 },
  { cx: 174, cy: 36, r: 1.45, opacity: 0.82 },
  { cx: 204, cy: 16, r: 1.8, opacity: 0.94, warm: true },
  { cx: 234, cy: 29, r: 1.25, opacity: 0.78 },
  { cx: 262, cy: 12, r: 1.55, opacity: 0.9 },
  { cx: 40, cy: 44, r: 1.05, opacity: 0.68 },
  { cx: 248, cy: 42, r: 1.1, opacity: 0.7, warm: true },
];

function DaylightSkyArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const skyId = `${idPrefix}-stage-day-sky`;
  const glowId = `${idPrefix}-stage-day-glow`;
  const cloudId = `${idPrefix}-stage-day-cloud`;
  const softId = `${idPrefix}-stage-day-soft`;
  const dotsId = `${idPrefix}-stage-day-dots`;
  const glowsId = `${idPrefix}-stage-day-glows`;

  return (
    <svg
      data-stage-art="daylight"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "96 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={skyId}
          x1="16"
          y1="0"
          x2="288"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop
            style={{
              stopColor: compact ? "var(--stage-day-btn-bottom)" : "var(--stage-day-bottom)",
            }}
          />
          <stop
            offset="0.52"
            style={{
              stopColor: compact ? "var(--stage-day-btn-mid)" : "var(--stage-day-mid)",
            }}
          />
          <stop
            offset="1"
            style={{
              stopColor: compact ? "var(--stage-day-btn-top)" : "var(--stage-day-top)",
            }}
          />
        </linearGradient>
        <radialGradient
          id={glowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(230 20) rotate(140) scale(130 82)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-day-glow-highlight)" }} stopOpacity="0.55" />
          <stop
            offset="0.55"
            style={{ stopColor: "var(--stage-day-glow-secondary)" }}
            stopOpacity="0.22"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-day-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={cloudId} x1="0" y1="60" x2="288" y2="96" gradientUnits="userSpaceOnUse">
          <stop style={{ stopColor: "var(--stage-day-highlight)" }} stopOpacity="0.65" />
          <stop
            offset="0.52"
            style={{ stopColor: "var(--stage-day-secondary)" }}
            stopOpacity="0.55"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-day-tertiary)" }} stopOpacity="0.5" />
        </linearGradient>
        <filter id={softId} x="-24" y="-24" width="336" height="144" filterUnits="userSpaceOnUse">
          <feGaussianBlur stdDeviation="4" />
        </filter>
        <pattern id={dotsId} width="288" height="96" patternUnits="userSpaceOnUse">
          {DAYLIGHT_DOTS.map((dot) => {
            const fill = dot.warm ? "var(--stage-day-dot-soft)" : "var(--stage-day-dot)";
            return (
              <g key={`${dot.cx}-${dot.cy}`}>
                {dot.r >= 1.5 ? (
                  <circle
                    cx={dot.cx}
                    cy={dot.cy}
                    r={dot.r * 2.2}
                    style={{ fill: "var(--stage-day-dot-halo)" }}
                    fillOpacity={dot.opacity * 0.38}
                  />
                ) : null}
                <circle
                  cx={dot.cx}
                  cy={dot.cy}
                  r={dot.r}
                  style={{ fill }}
                  fillOpacity={dot.opacity}
                />
              </g>
            );
          })}
        </pattern>
        <pattern id={glowsId} width="640" height="96" patternUnits="userSpaceOnUse">
          <rect width="640" height="96" fill={`url(#${glowId})`} />
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${skyId})`} />
      <rect width="100%" height="96" fill={`url(#${glowsId})`} />
      <rect width="100%" height="96" fill={`url(#${dotsId})`} />

      <g filter={`url(#${softId})`}>
        <path
          d="M-12 88C-12 74 0 63 14 63C18 50 30 41 44 41C58 41 70 49 74 62C79 57 86 54 94 54C110 54 123 66 124 82C132 83 138 88 141 96H-12V88Z"
          fill={`url(#${cloudId})`}
        />
      </g>
      <g filter={`url(#${softId})`}>
        <path
          d="M150 96C151 84 161 75 173 75C176 64 186 57 198 57C210 57 220 64 223 75C231 75 238 80 241 87C250 87 257 91 260 96H150Z"
          fill={`url(#${cloudId})`}
          fillOpacity="0.85"
        />
      </g>
    </svg>
  );
}
