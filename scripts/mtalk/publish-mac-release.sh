#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ARCH="${VELO_ARCH:-${MTALK_ARCH:-$(uname -m)}}"
case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|x64) ARCH="x64" ;;
  *) echo "Unsupported macOS arch: $ARCH" >&2; exit 1 ;;
esac

if [ -f "$HOME/.config/vite-plus/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.config/vite-plus/env"
fi

# .env.mtalk.local is the name this file had before the rename; it is still read.
for env_file in "$REPO_ROOT/.env.mtalk.local" "$REPO_ROOT/.env.velo.local"; do
  if [ -f "$env_file" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$env_file"
    set +a
  fi
done

SKIP_BUILD=0
TAG=""
for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    *) TAG="$arg" ;;
  esac
done

if [ -z "$TAG" ]; then
  TAG="fleet-$(date -u +%Y%m%d-%H%M%S)"
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "GitHub CLI ('gh') is required to publish a release. Install with: brew install gh" >&2
  exit 1
fi

cd "$REPO_ROOT"

if [ "$SKIP_BUILD" != "1" ]; then
  echo "==> Building Velo.app (macOS $ARCH)..."
  node scripts/build-desktop-artifact.ts --platform mac --target dir --arch "$ARCH"
fi

BUILT_APP="$REPO_ROOT/release/mac-${ARCH}/Velo.app"
if [ ! -d "$BUILT_APP" ]; then
  echo "Expected built app at $BUILT_APP" >&2
  exit 1
fi

SHORT_SHA="$(git rev-parse --short HEAD)"
ORIGIN_URL="$(git remote get-url origin 2>/dev/null || true)"
DEFAULT_REPO="$(printf '%s' "$ORIGIN_URL" | sed -E 's#^https?://github\.com/##; s#^git@github\.com:##; s#\.git$##')"
RELEASE_REPO="${VELO_RELEASE_REPO:-${MTALK_RELEASE_REPO:-${DEFAULT_REPO:-markwai/mTalk}}}"

echo "==> Stamping mtalk-build-info.json ($TAG / $SHORT_SHA)..."
STAMP_JSON="$(node scripts/mtalk/compat-hash.ts stamp \
  --output "$BUILT_APP/Contents/Resources/mtalk-build-info.json" \
  --tag "$TAG" \
  --commit "$SHORT_SHA" \
  --repo "$RELEASE_REPO" \
  --arch "$ARCH")"
BUILT_AT="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).builtAt)' "$STAMP_JSON")"

bash "$REPO_ROOT/scripts/mtalk/sign-mac-app.sh" "$BUILT_APP"

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

ARCHIVE_NAME="Velo-macos-${ARCH}.tar.gz"
ARCHIVE_PATH="$STAGE_DIR/$ARCHIVE_NAME"
APPCODE_NAME="Velo-appcode-${ARCH}.tar.gz"
APPCODE_PATH="$STAGE_DIR/$APPCODE_NAME"
MANIFEST_NAME="velo-release-manifest.json"
MANIFEST_PATH="$STAGE_DIR/$MANIFEST_NAME"
CHECKSUM_PATH="$STAGE_DIR/SHA256SUMS"

echo "==> Packaging $ARCHIVE_NAME..."
ditto -c -k --sequesterRsrc --keepParent "$BUILT_APP" "$STAGE_DIR/Velo-macos-${ARCH}.zip"
tar -C "$(dirname "$BUILT_APP")" -czf "$ARCHIVE_PATH" "Velo.app"

echo "==> Packaging $APPCODE_NAME and $MANIFEST_NAME..."
node scripts/mtalk/build-appcode-overlay.ts \
  --skip-build \
  --out-tar "$APPCODE_PATH" \
  --out-manifest "$MANIFEST_PATH" \
  --full-app-tar "$ARCHIVE_PATH" \
  --tag "$TAG" \
  --commit "$SHORT_SHA" \
  --arch "$ARCH" \
  --built-at "$BUILT_AT"

(cd "$STAGE_DIR" && shasum -a 256 "$ARCHIVE_NAME" "Velo-macos-${ARCH}.zip" "$APPCODE_NAME" "$MANIFEST_NAME" > "$CHECKSUM_PATH")

echo "==> Publishing GitHub Release '$TAG' on $RELEASE_REPO (commit $SHORT_SHA)..."
if gh release view "$TAG" --repo "$RELEASE_REPO" >/dev/null 2>&1; then
  gh release upload "$TAG" --repo "$RELEASE_REPO" "$ARCHIVE_PATH" "$STAGE_DIR/Velo-macos-${ARCH}.zip" "$APPCODE_PATH" "$MANIFEST_PATH" "$CHECKSUM_PATH" --clobber
else
  gh release create "$TAG" \
    --repo "$RELEASE_REPO" \
    "$ARCHIVE_PATH" \
    "$STAGE_DIR/Velo-macos-${ARCH}.zip" \
    "$APPCODE_PATH" \
    "$MANIFEST_PATH" \
    "$CHECKSUM_PATH" \
    --title "Velo $TAG ($SHORT_SHA)" \
    --notes "macOS ($ARCH) build from commit \`$SHORT_SHA\`.

Install: \`curl -fsSL https://raw.githubusercontent.com/$RELEASE_REPO/main/scripts/mtalk/install-mac-release.sh | sh\`

A Mac still on mTalk, or on a Velo from before 2026-12-18, shows no update here. Move it across once with: \`curl -fsSL https://raw.githubusercontent.com/$RELEASE_REPO/main/scripts/mtalk/migrate-to-velo.sh | bash\`"
fi

echo "==> Published release '$TAG'."
echo "Install on any other Mac with:"
echo "  curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/install-mac-release.sh | sh"
