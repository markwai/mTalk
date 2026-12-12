import type { ProjectIconColor } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { Suspense, useRef, useSyncExternalStore } from "react";
import { Appearance, Platform, View } from "react-native";
import Svg, { Rect, Text } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { LucideProjectIcon } from "../components/LucideProjectIcon";
import { countGlyphs, projectIconColorClassNames, type ProjectIconGlyph } from "../lib/projectIcon";

const TILE_SIZE = 48;

type AppearanceMode = "light" | "dark";

interface PendingTile {
  readonly appearance: AppearanceMode;
  readonly key: string;
  readonly glyph: ProjectIconGlyph;
  readonly promise: Promise<string>;
  readonly resolve: (uri: string) => void;
  readonly reject: () => void;
}

const tiles = new Map<string, PendingTile>();
let pendingTiles: ReadonlyArray<PendingTile> = [];
const listeners = new Set<() => void>();

// iOS follows the native scheme, including the in-app override. Rasterized chips need a new PNG after a switch.
export const projectGlyphAppearanceAtom = Atom.make((get): AppearanceMode => {
  if (Platform.OS !== "ios") return "light";
  const subscription = Appearance.addChangeListener(({ colorScheme }) =>
    get.setSelf(colorScheme === "dark" ? "dark" : "light"),
  );
  get.addFinalizer(() => subscription.remove());
  return Appearance.getColorScheme() === "dark" ? "dark" : "light";
});

export function projectGlyphKey(glyph: ProjectIconGlyph, appearance: AppearanceMode): string {
  return JSON.stringify({ glyph, appearance: glyph.kind === "emoji" ? "light" : appearance });
}

function rasterize(key: string): Promise<string> {
  const existing = tiles.get(key);
  if (existing) return existing.promise;
  let resolve!: (uri: string) => void;
  let reject!: () => void;
  const promise = new Promise<string>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  const { glyph, appearance } = JSON.parse(key) as Pick<PendingTile, "glyph" | "appearance">;
  const tile = { key, glyph, appearance, promise, resolve, reject };
  tiles.set(key, tile);
  pendingTiles = [...pendingTiles, tile];
  queueMicrotask(notify);
  return promise;
}

function finish(tile: PendingTile, base64: string | undefined) {
  if (base64) {
    tile.resolve(`data:image/png;base64,${base64.replace(/\s/g, "")}`);
  } else {
    tile.reject();
  }
  pendingTiles = pendingTiles.filter((pending) => pending !== tile);
  notify();
}

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

class ProjectGlyphRasterizeError extends Schema.TaggedError<ProjectGlyphRasterizeError>()(
  "ProjectGlyphRasterizeError",
  { key: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not rasterize the project glyph ${this.key}.`;
  }
}

export const projectGlyphImageAtom = Atom.family((key: string) =>
  Atom.make(
    Effect.tryPromise({
      try: () => rasterize(key),
      catch: (cause) => new ProjectGlyphRasterizeError({ key, cause }),
    }),
  ).pipe(Atom.keepAlive, Atom.withLabel(`mobile-project-glyph-image:${key}`)),
);

export function ProjectChipIconRasterizer() {
  const pending = useSyncExternalStore(subscribe, () => pendingTiles);
  return pending.map((tile) => <GlyphCapture key={tile.key} tile={tile} />);
}

function captureTile(svg: Svg, tile: PendingTile) {
  try {
    svg.toDataURL(
      (base64?: string) => finish(tile, base64),
      Platform.OS === "ios" ? { width: TILE_SIZE, height: TILE_SIZE } : undefined,
    );
  } catch {
    finish(tile, undefined);
  }
}

function GlyphCapture(props: { readonly tile: PendingTile }) {
  const started = useRef(false);
  const capture = (svg: Svg | null) => {
    if (!svg || started.current) return;
    started.current = true;
    requestAnimationFrame(() => captureTile(svg, props.tile));
  };
  const { glyph } = props.tile;
  return (
    <View
      pointerEvents="none"
      style={{ position: "absolute", left: -TILE_SIZE * 4, top: 0, opacity: 0 }}
    >
      {glyph.kind === "lucide" ? (
        <Suspense fallback={null}>
          <LucideProjectIcon
            onSvg={capture}
            appearance={props.tile.appearance}
            name={glyph.name}
            color={glyph.color}
            size={TILE_SIZE}
          />
        </Suspense>
      ) : (
        <Svg ref={capture} width={TILE_SIZE} height={TILE_SIZE}>
          {glyph.kind === "emoji" ? (
            <Text
              x={TILE_SIZE / 2}
              y={TILE_SIZE * 0.8}
              textAnchor="middle"
              fontSize={TILE_SIZE * 0.8}
            >
              {glyph.emoji}
            </Text>
          ) : (
            <MonogramTile
              appearance={props.tile.appearance}
              text={glyph.text}
              color={glyph.color}
            />
          )}
        </Svg>
      )}
    </View>
  );
}

function MonogramTile(props: {
  readonly appearance: AppearanceMode;
  readonly text: string;
  readonly color: ProjectIconColor;
}) {
  const classNames = projectIconColorClassNames(
    props.color,
    Platform.OS === "ios" ? props.appearance : undefined,
  );
  const background = useResolveClassNames(classNames.background);
  const foreground = useResolveClassNames(`font-mono ${classNames.text}`);
  const fontSize = TILE_SIZE * (countGlyphs(props.text) === 1 ? 0.6 : 0.515625);
  return (
    <>
      <Rect
        width={TILE_SIZE}
        height={TILE_SIZE}
        rx={TILE_SIZE * 0.25}
        fill={String(background.backgroundColor)}
      />
      <Text
        x={TILE_SIZE / 2}
        y={TILE_SIZE / 2 + fontSize * 0.36}
        textAnchor="middle"
        fill={String(foreground.color)}
        fontFamily={typeof foreground.fontFamily === "string" ? foreground.fontFamily : undefined}
        fontWeight="700"
        fontSize={fontSize}
      >
        {props.text}
      </Text>
    </>
  );
}
