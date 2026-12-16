#!/usr/bin/env node

// Android masks a 72dp safe area inside 108dp; full-bleed backgrounds and a separate wordmark avoid double silhouettes/cropping.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import sharp from "sharp";

type IconVariant = "dev" | "nightly";

const ADAPTIVE_CANVAS = 432;
// Track bounds in the 1024 space of assets/prod/mark.svg and the painted mark.png; the
// fraction (of the canvas, for the longer side) keeps the claw tips inside the circular mask.
const TEXT = { x: 193, y: 156, width: 638, height: 714, fraction: 0.54 };
const DEV_ANNOTATIONS = { x: 6, y: 5, width: 89, height: 89, fraction: 0.38 };
const COMPOSER_CANVAS_PT = 1024;
const SVG_DENSITY = 300;
const OUTPUT_DIRECTORY = "apps/mobile/assets";

export class AndroidIconRenderError extends Schema.TaggedError<AndroidIconRenderError>()(
  "AndroidIconRenderError",
  { layer: Schema.String, cause: Schema.Defect() },
) {}

const centerTransform = (size: number, box: typeof TEXT) => {
  const scale = (size * box.fraction) / Math.max(box.width, box.height);
  const tx = (size - box.width * scale) / 2 - box.x * scale;
  const ty = (size - box.height * scale) / 2 - box.y * scale;
  return `translate(${tx.toFixed(3)} ${ty.toFixed(3)}) scale(${scale.toFixed(4)})`;
};

const canvasSvg = (size: number, inner: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none">${inner}</svg>`;

// Remove the iOS 10pt corner clip; Android's own mask needs full bleed.
const fullBleed = (svg: string) =>
  svg.replace(/<rect width="128" height="128" rx="10"\/>/, '<rect width="128" height="128"/>');

const rasterize = (layer: string, svg: string, width: number, height = width) =>
  Effect.tryPromise({
    try: () =>
      sharp(Buffer.from(svg), { density: SVG_DENSITY }).resize(width, height).png().toBuffer(),
    catch: (cause) => new AndroidIconRenderError({ layer, cause }),
  });

const composite = (
  layer: string,
  base: Buffer,
  overlays: ReadonlyArray<{ input: Buffer; left?: number; top?: number }>,
) =>
  Effect.tryPromise({
    try: () =>
      sharp(base)
        .composite([...overlays])
        .png()
        .toBuffer(),
    catch: (cause) => new AndroidIconRenderError({ layer, cause }),
  });

const readLayerSource = Effect.fn("androidIcons.readLayerSource")(function* (
  repositoryRoot: string,
  variant: IconVariant,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(
    path.join(repositoryRoot, "assets", variant, "app-icon.icon", "Assets", file),
  );
});

const renderMark = Effect.fn("androidIcons.renderMark")(function* (
  repositoryRoot: string,
  size: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const svg = yield* fs.readFileString(path.join(repositoryRoot, "assets", "prod", "mark.svg"));
  const paths = (svg.match(/<path[^>]*\/>/g) ?? []).map((element) =>
    element.replace(/fill="[^"]*"/, 'fill="white"'),
  );
  return yield* rasterize(
    "mark",
    canvasSvg(size, `<g transform="${centerTransform(size, TEXT)}">${paths.join("")}</g>`),
    size,
  );
});

const readProductionLayer = Effect.fn("androidIcons.readProductionLayer")(function* (
  repositoryRoot: string,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFile(
    path.join(repositoryRoot, "assets", "prod", "app-icon.icon", "Assets", file),
  );
});

const renderProductionForeground = Effect.fn("androidIcons.renderProductionForeground")(function* (
  repositoryRoot: string,
  size: number,
) {
  const mark = Buffer.from(yield* readProductionLayer(repositoryRoot, "mark.png"));
  const image = `<image width="${COMPOSER_CANVAS_PT}" height="${COMPOSER_CANVAS_PT}" href="data:image/png;base64,${mark.toString("base64")}"/>`;
  return yield* rasterize(
    "prod-foreground",
    canvasSvg(size, `<g transform="${centerTransform(size, TEXT)}">${image}</g>`),
    size,
  );
});

const renderProductionBackground = Effect.fn("androidIcons.renderProductionBackground")(function* (
  repositoryRoot: string,
  size: number,
) {
  const paper = yield* readProductionLayer(repositoryRoot, "paper.png");
  return yield* Effect.tryPromise({
    try: () => sharp(paper).resize(size, size).png().toBuffer(),
    catch: (cause) => new AndroidIconRenderError({ layer: "prod-background", cause }),
  });
});

const renderDevelopmentBackground = Effect.fn("androidIcons.renderDevelopmentBackground")(
  function* (repositoryRoot: string, size: number) {
    const annotations = yield* readLayerSource(repositoryRoot, "dev", "annotations.svg");
    const defs = annotations.match(/<defs>[\s\S]*?<\/defs>/)?.[0] ?? "";
    const body = annotations.replace(/^[\s\S]*?<\/defs>/, "").replace(/<\/svg>\s*$/, "");
    const paper = yield* readLayerSource(repositoryRoot, "dev", "background.svg");
    const background = yield* rasterize("dev-background", fullBleed(paper), size);
    const overlay = yield* rasterize(
      "dev-annotations",
      canvasSvg(
        size,
        `${defs}<g transform="${centerTransform(size, DEV_ANNOTATIONS)}">${body}</g>`,
      ),
      size,
    );
    return yield* composite("dev-background", background, [{ input: overlay }]);
  },
);

const renderNightlyBackground = Effect.fn("androidIcons.renderNightlyBackground")(function* (
  repositoryRoot: string,
  size: number,
) {
  // Match assets/nightly/app-icon.icon/icon.json; omit blur, which Icon Composer ignores and rasterization smears.
  const clouds = [
    { file: "cloud-lower-left.svg", scale: 25, translation: [-309.6375, 268.66077693836917] },
    {
      file: "cloud-upper-right.svg",
      scale: 15,
      translation: [387.9605131881942, -134.30064713259117],
    },
  ] as const;
  const k = size / COMPOSER_CANVAS_PT;
  const overlays = yield* Effect.forEach(clouds, (cloud) =>
    Effect.gen(function* () {
      const width = Math.round(64 * cloud.scale * k);
      const height = Math.round(32 * cloud.scale * k);
      const left = Math.round((COMPOSER_CANVAS_PT / 2 + cloud.translation[0]) * k - width / 2);
      const top = Math.round((COMPOSER_CANVAS_PT / 2 + cloud.translation[1]) * k - height / 2);
      const source = yield* readLayerSource(repositoryRoot, "nightly", cloud.file);
      const png = yield* rasterize(
        cloud.file,
        source.replace(/ filter="url\(#soft\)"/, ""),
        width,
        height,
      );
      const x0 = Math.max(0, left);
      const y0 = Math.max(0, top);
      const x1 = Math.min(size, left + width);
      const y1 = Math.min(size, top + height);
      const clipped = yield* Effect.tryPromise({
        try: () =>
          sharp(png)
            .extract({ left: x0 - left, top: y0 - top, width: x1 - x0, height: y1 - y0 })
            .png()
            .toBuffer(),
        catch: (cause) => new AndroidIconRenderError({ layer: cloud.file, cause }),
      });
      return { input: clipped, left: x0, top: y0 };
    }),
  );
  const sky = yield* readLayerSource(repositoryRoot, "nightly", "background.svg");
  const background = yield* rasterize("nightly-background", fullBleed(sky), size);
  return yield* composite("nightly-background", background, overlays);
});

const exportAndroidIcons = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const mark = yield* renderMark(repositoryRoot, ADAPTIVE_CANVAS);
  const outputs = [
    ["android-icon-foreground.png", mark],
    ["android-icon-mark.png", mark],
    [
      "android-icon-foreground-prod.png",
      yield* renderProductionForeground(repositoryRoot, ADAPTIVE_CANVAS),
    ],
    [
      "android-icon-background-prod.png",
      yield* renderProductionBackground(repositoryRoot, ADAPTIVE_CANVAS),
    ],
    [
      "android-icon-background-dev.png",
      yield* renderDevelopmentBackground(repositoryRoot, ADAPTIVE_CANVAS),
    ],
    [
      "android-icon-background-nightly.png",
      yield* renderNightlyBackground(repositoryRoot, ADAPTIVE_CANVAS),
    ],
  ] as const;
  for (const [name, contents] of outputs) {
    yield* fs.writeFile(path.join(repositoryRoot, OUTPUT_DIRECTORY, name), contents);
    yield* Console.log(`wrote ${OUTPUT_DIRECTORY}/${name}`);
  }
});

if (import.meta.main) {
  exportAndroidIcons.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
