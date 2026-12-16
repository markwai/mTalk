# Brand: name and app icon

## Decision

The app is being renamed **Velo** (from Velociraptor; Latin _velox_, "swift"). Dictation spells it reliably, which matters because users talk to their agents ("start a new Velo thread").

The production icon is a three-toed raptor track. It is painted as a transparent watercolour wash on cold-press paper, so it reads as a sibling of the Tide Browser icon. Dark mode paints the same track on a deep forest-green ground.

## Paths considered (2026-12-15 → 12-16)

| Name / mark                     | Why it was dropped                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| m4, m⁴ glyph on a blue tile     | "m4" is too short and dictation renders it as "M4" or "em for".                                          |
| Pod, p·d monogram               | The mark read as the Beats "b" in a circle.                                                              |
| Pod, two-bowl "pd"              | Too close to the Peak Design logo.                                                                       |
| Pod, round sauropod footprint   | It read as a pet paw, the name "Pod" was too short, and Kubernetes pods clash with it in voice commands. |
| Diplo, Stego, Bronto and others | Diplo was the runner-up. Velo is punchier and passed a dictation test.                                   |

## Regenerating the icon

The painter adapts Tide's `scripts/paint-onboarding-art.py` (`paint_mark`), and `track.py` holds the geometry. Option 1 ("Fossil track") is the one that shipped.

```sh
uv run --python 3.11 --with numpy --with pillow --with scipy --with shapely docs/mtalk/brand/velo_icon.py /tmp/velo 1
```

Copy the outputs into place:

| Output                 | Destination                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `opt1-mark-light.png`  | `assets/prod/app-icon.icon/Assets/mark.png`                                        |
| `opt1-mark-dark.png`   | `assets/prod/app-icon.icon/Assets/mark-dark.png`                                   |
| `paper-light-1024.png` | `assets/prod/app-icon.icon/Assets/paper.png`                                       |
| `bg-dark-1024.png`     | `assets/prod/app-icon.icon/Assets/paper-dark.png`                                  |
| `opt1-mark.svg`        | `assets/prod/mark.svg` (the flat silhouette used for Android and monochrome icons) |

Then run `vp run icons:export` and `vp run icons:export:android`, and export `assets/prod/black-macos-1024.png` as [assets/README.md](../../../assets/README.md) describes. The committed macOS PNG was approximated without the Icon Composer app: the iOS export scaled to 824 px, inset 100 px, with a soft shadow.

In `icon.json`, hidden layers pick the paper or dark ground for each appearance. The tinted and clear modes hide the painting and show a white track, which iOS then recolours.
