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

DEV_ID_HASH=""
SIGN_INFO="$(codesign -dvv "$BUILT_APP" 2>&1 || true)"
if [[ "$SIGN_INFO" == *"Authority=Developer ID Application:"* ]]; then
  DEV_ID_HASH="${VELO_MAC_SIGN_IDENTITY:-${MTALK_MAC_SIGN_IDENTITY:-}}"
  if [ -z "$DEV_ID_HASH" ]; then
    DEV_ID_HASH="$(security find-identity -v -p codesigning 2>/dev/null | grep 'Developer ID Application:' | head -n 1 | awk '{print $2}' || true)"
  fi
fi

ASC_KEY_ID="${VELO_ASC_KEY_ID:-${MTALK_ASC_KEY_ID:-${APPLE_API_KEY_ID:-}}}"
ASC_ISSUER_ID="${VELO_ASC_ISSUER_ID:-${MTALK_ASC_ISSUER_ID:-${APPLE_API_ISSUER:-}}}"
ASC_KEY_PATH="${VELO_ASC_KEY_PATH:-${MTALK_ASC_KEY_PATH:-${APPLE_API_KEY:-}}}"
if [ -z "$ASC_KEY_PATH" ] && [ -n "$ASC_KEY_ID" ]; then
  ASC_KEY_PATH="$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8"
fi

CAN_NOTARIZE=0
if [ "${VELO_SKIP_NOTARIZE:-0}" != "1" ] \
  && [ -n "$DEV_ID_HASH" ] \
  && [ -n "$ASC_KEY_ID" ] \
  && [ -n "$ASC_ISSUER_ID" ] \
  && [ -f "$ASC_KEY_PATH" ]; then
  CAN_NOTARIZE=1
fi

notarize_and_staple() {
  local submit_path="$1"
  local staple_target="$2"
  local label="$3"

  echo "==> Submitting $label for Apple notarization..."
  local result_json
  result_json="$(xcrun notarytool submit "$submit_path" \
    --key "$ASC_KEY_PATH" \
    --key-id "$ASC_KEY_ID" \
    --issuer "$ASC_ISSUER_ID" \
    --wait \
    --timeout 20m \
    --output-format json || true)"

  local status submission_id
  status="$(node -e 'try { const d = JSON.parse(process.argv[1]); process.stdout.write(String(d.status ?? "")); } catch {}' "$result_json")"
  submission_id="$(node -e 'try { const d = JSON.parse(process.argv[1]); process.stdout.write(String(d.id ?? "")); } catch {}' "$result_json")"

  if [ "$status" != "Accepted" ]; then
    echo "Apple notarization failed for $label (status=${status:-unknown}, id=${submission_id:-none})." >&2
    if [ -n "$result_json" ]; then
      printf '%s\n' "$result_json" >&2
    fi
    if [ -n "$submission_id" ]; then
      xcrun notarytool log "$submission_id" \
        --key "$ASC_KEY_PATH" \
        --key-id "$ASC_KEY_ID" \
        --issuer "$ASC_ISSUER_ID" >&2 || true
    fi
    exit 1
  fi

  echo "==> Notarization accepted ($submission_id). Stapling $label..."
  local attempt
  for attempt in 1 2 3; do
    if xcrun stapler staple "$staple_target"; then
      break
    fi
    if [ "$attempt" -eq 3 ]; then
      echo "Could not staple notarization ticket to $label after 3 attempts." >&2
      exit 1
    fi
    echo "==> Stapler retry $attempt/3 after brief propagation delay..."
    sleep 5
  done
  xcrun stapler validate "$staple_target"
}

NOTARIZED=0
if [ "$CAN_NOTARIZE" = "1" ]; then
  APP_NOTARIZE_ZIP="$STAGE_DIR/notarize-Velo.zip"
  ditto -c -k --sequesterRsrc --keepParent "$BUILT_APP" "$APP_NOTARIZE_ZIP"
  notarize_and_staple "$APP_NOTARIZE_ZIP" "$BUILT_APP" "Velo.app"
  rm -f "$APP_NOTARIZE_ZIP"
  spctl --assess --type execute --verbose=2 "$BUILT_APP"
  NOTARIZED=1
else
  if [ "${VELO_SKIP_NOTARIZE:-0}" = "1" ]; then
    echo "==> Skipping Apple notarization (VELO_SKIP_NOTARIZE=1)."
  elif [ -z "$DEV_ID_HASH" ]; then
    echo "==> Skipping Apple notarization (not signed with a Developer ID Application certificate)."
  else
    echo "==> Skipping Apple notarization (missing ASC key ID, issuer ID, or .p8 key at '${ASC_KEY_PATH:-unset}')."
  fi
fi

ARCHIVE_NAME="Velo-macos-${ARCH}.tar.gz"
ARCHIVE_PATH="$STAGE_DIR/$ARCHIVE_NAME"
ZIP_NAME="Velo-macos-${ARCH}.zip"
ZIP_PATH="$STAGE_DIR/$ZIP_NAME"
DMG_NAME="Velo-macos-${ARCH}.dmg"
DMG_PATH="$STAGE_DIR/$DMG_NAME"
APPCODE_NAME="Velo-appcode-${ARCH}.tar.gz"
APPCODE_PATH="$STAGE_DIR/$APPCODE_NAME"
MANIFEST_NAME="velo-release-manifest.json"
MANIFEST_PATH="$STAGE_DIR/$MANIFEST_NAME"
CHECKSUM_PATH="$STAGE_DIR/SHA256SUMS"

echo "==> Packaging $ARCHIVE_NAME and $ZIP_NAME..."
ditto -c -k --sequesterRsrc --keepParent "$BUILT_APP" "$ZIP_PATH"
tar -C "$(dirname "$BUILT_APP")" -czf "$ARCHIVE_PATH" "Velo.app"

UPLOAD_FILES=("$ARCHIVE_PATH" "$ZIP_PATH")
CHECKSUM_FILES=("$ARCHIVE_NAME" "$ZIP_NAME")

if [ "$NOTARIZED" = "1" ]; then
  echo "==> Packaging, signing, and notarizing $DMG_NAME..."
  DMG_STAGE="$STAGE_DIR/dmg-root"
  mkdir -p "$DMG_STAGE"
  ditto "$BUILT_APP" "$DMG_STAGE/Velo.app"
  ln -s /Applications "$DMG_STAGE/Applications"
  hdiutil create -volname "Velo" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_PATH" >/dev/null
  rm -rf "$DMG_STAGE"

  codesign --force --timestamp --sign "$DEV_ID_HASH" "$DMG_PATH"
  notarize_and_staple "$DMG_PATH" "$DMG_PATH" "$DMG_NAME"
  UPLOAD_FILES+=("$DMG_PATH")
  CHECKSUM_FILES+=("$DMG_NAME")
fi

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

UPLOAD_FILES+=("$APPCODE_PATH" "$MANIFEST_PATH" "$CHECKSUM_PATH")
CHECKSUM_FILES+=("$APPCODE_NAME" "$MANIFEST_NAME")

(cd "$STAGE_DIR" && shasum -a 256 "${CHECKSUM_FILES[@]}" > "$CHECKSUM_PATH")

if [ "$NOTARIZED" = "1" ]; then
  RELEASE_NOTES="macOS ($ARCH) build from commit \`$SHORT_SHA\` (Developer ID signed & Apple notarized).

Download DMG: https://github.com/$RELEASE_REPO/releases/download/$TAG/$DMG_NAME

Or install from Terminal: \`curl -fsSL https://raw.githubusercontent.com/$RELEASE_REPO/main/scripts/mtalk/install-mac-release.sh | sh\`

A Mac still on mTalk, or on a Velo from before 2026-12-18, shows no update here. Move it across once with: \`curl -fsSL https://raw.githubusercontent.com/$RELEASE_REPO/main/scripts/mtalk/migrate-to-velo.sh | bash\`"
else
  RELEASE_NOTES="macOS ($ARCH) build from commit \`$SHORT_SHA\` (un-notarized build; install via curl below).

Install: \`curl -fsSL https://raw.githubusercontent.com/$RELEASE_REPO/main/scripts/mtalk/install-mac-release.sh | sh\`

A Mac still on mTalk, or on a Velo from before 2026-12-18, shows no update here. Move it across once with: \`curl -fsSL https://raw.githubusercontent.com/$RELEASE_REPO/main/scripts/mtalk/migrate-to-velo.sh | bash\`"
fi

echo "==> Publishing GitHub Release '$TAG' on $RELEASE_REPO (commit $SHORT_SHA)..."
if gh release view "$TAG" --repo "$RELEASE_REPO" >/dev/null 2>&1; then
  gh release upload "$TAG" --repo "$RELEASE_REPO" "${UPLOAD_FILES[@]}" --clobber
  gh release edit "$TAG" --repo "$RELEASE_REPO" --notes "$RELEASE_NOTES"
else
  gh release create "$TAG" \
    --repo "$RELEASE_REPO" \
    "${UPLOAD_FILES[@]}" \
    --title "Velo $TAG ($SHORT_SHA)" \
    --notes "$RELEASE_NOTES"
fi

echo "==> Published release '$TAG'."
if [ "$NOTARIZED" = "1" ]; then
  echo "Direct DMG download:"
  echo "  https://github.com/$RELEASE_REPO/releases/download/$TAG/$DMG_NAME"
fi
echo "Install on any other Mac with:"
echo "  curl -fsSL https://raw.githubusercontent.com/$RELEASE_REPO/main/scripts/mtalk/install-mac-release.sh | sh"
