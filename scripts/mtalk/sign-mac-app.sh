#!/usr/bin/env bash
# Signs a built macOS Velo.app bundle with a stable local Keychain certificate
# (Developer ID Application or Apple Development) AFTER mtalk-build-info.json is stamped.
# A stable signing identity lets macOS Keychain ("mtalk Safe Storage") and TCC permissions
# persist across 1-click in-app updates instead of re-prompting on every rebuild.
# Developer ID Application uses inside-out hardened-runtime signing + secure timestamps
# so the bundle passes Apple notarization and Gatekeeper on other Macs.
set -euo pipefail

APP_PATH="${1:-}"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  echo "Usage: $0 <path-to-Velo.app>" >&2
  exit 1
fi

if [ "${VELO_SKIP_MAC_SIGN:-${MTALK_SKIP_MAC_SIGN:-0}}" = "1" ]; then
  echo "==> Skipping macOS code signing (VELO_SKIP_MAC_SIGN=1)."
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ENTITLEMENTS_PATH="$SCRIPT_DIR/entitlements.mac.plist"

resolve_identity() {
  if [ -n "${VELO_MAC_SIGN_IDENTITY:-${MTALK_MAC_SIGN_IDENTITY:-}}" ]; then
    printf '%s' "${VELO_MAC_SIGN_IDENTITY:-$MTALK_MAC_SIGN_IDENTITY}"
    return 0
  fi

  local identities
  identities="$(security find-identity -v -p codesigning 2>/dev/null || true)"

  local match
  match="$(printf '%s\n' "$identities" | grep 'Developer ID Application:' | head -n 1 | awk '{print $2}' || true)"
  if [ -n "$match" ]; then
    printf '%s' "$match"
    return 0
  fi

  match="$(printf '%s\n' "$identities" | grep 'Apple Development:' | head -n 1 | awk '{print $2}' || true)"
  if [ -n "$match" ]; then
    printf '%s' "$match"
    return 0
  fi

  return 1
}

SIGN_IDENTITY="$(resolve_identity || true)"
if [ -z "$SIGN_IDENTITY" ]; then
  echo "==> No local macOS signing certificate found in Keychain; keeping ad-hoc signature."
  exit 0
fi

SIGN_LABEL="$(security find-identity -v -p codesigning 2>/dev/null | grep -i "$SIGN_IDENTITY" | head -n 1 | sed -E 's/.*"([^"]+)".*/\1/' || printf '%s' "$SIGN_IDENTITY")"
echo "==> Signing $APP_PATH with '$SIGN_LABEL'..."

if [[ "$SIGN_LABEL" == Developer\ ID\ Application:* ]]; then
  if [ ! -f "$ENTITLEMENTS_PATH" ]; then
    echo "Missing macOS entitlements file at $ENTITLEMENTS_PATH" >&2
    exit 1
  fi

  # 1. Sign all nested Mach-O binaries (libraries, native addons, helper executables) deepest-first.
  while IFS= read -r target; do
    [ -n "$target" ] || continue
    file_desc="$(file -b "$target" 2>/dev/null || true)"
    case "$file_desc" in
      *Mach-O*executable*)
        codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS_PATH" --sign "$SIGN_IDENTITY" "$target"
        ;;
      *Mach-O*)
        codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$target"
        ;;
    esac
  done < <(
    find "$APP_PATH/Contents" -type f ! -type l \
      | awk -F/ '{ print NF "\t" $0 }' \
      | sort -rn \
      | cut -f2-
  )

  # 2. Sign nested frameworks, helper apps, app extensions, and XPC services deepest-first.
  while IFS= read -r bundle; do
    [ -n "$bundle" ] || continue
    case "$bundle" in
      *.framework)
        codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$bundle"
        ;;
      *)
        codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS_PATH" --sign "$SIGN_IDENTITY" "$bundle"
        ;;
    esac
  done < <(
    find "$APP_PATH/Contents" -type d \( -name '*.framework' -o -name '*.app' -o -name '*.appex' -o -name '*.xpc' \) \
      | awk -F/ '{ print NF "\t" $0 }' \
      | sort -rn \
      | cut -f2-
  )

  # 3. Sign the top-level app bundle last.
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS_PATH" --sign "$SIGN_IDENTITY" "$APP_PATH"
else
  codesign --force --deep --sign "$SIGN_IDENTITY" "$APP_PATH"
fi

codesign --verify --deep --strict "$APP_PATH"
echo "==> Verified macOS code signature."
